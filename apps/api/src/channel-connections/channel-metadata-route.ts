import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  onRequestHookHandler
} from "fastify";
import {
  sendMetadataError as sendError,
  metadataNotFound as notFound,
  metadataBadRequest,
  requireLocalMetadataPermission as requirePermission,
  installLocalMetadataHttp
} from "../local-metadata-http.js";
import { getVerifiedWorkspaceMembershipRole } from "../workspace-context-guard.js";
import {
  type ChannelRole,
  confirmationIdInput,
  isChannelRole,
  validVersion
} from "./channel-metadata-input.js";
import type { ChannelMetadataRepository } from "./channel-metadata-repository.js";

const PATH = "/workspaces/:workspaceId/channel-connections";
const READ = "nashir.channel_connections.read",
  MANAGE = "nashir.channel_connections.manage";
interface Params {
  workspaceId: string;
  channelConnectionId?: string;
}
interface Options {
  channelMetadataRepository: ChannelMetadataRepository;
  workspaceContextGuardHook: (
    request: FastifyRequest,
    reply: FastifyReply
  ) => Promise<void>;
}
const badRequest = metadataBadRequest("Invalid channel metadata request.");
function resultError(
  request: FastifyRequest,
  reply: FastifyReply,
  outcome:
    | "invalid_input"
    | "not_found"
    | "version_conflict"
    | "conflict"
    | "review_required",
  create = false
) {
  switch (outcome) {
    case "invalid_input":
      return sendError(
        request,
        reply,
        422,
        "VALIDATION_FAILED",
        "Invalid channel metadata."
      );
    case "not_found":
      return notFound(request, reply);
    case "version_conflict":
      return sendError(
        request,
        reply,
        409,
        "VERSION_CONFLICT",
        "Resource version conflict. Reload before editing."
      );
    case "review_required":
      return sendError(
        request,
        reply,
        409,
        "REVIEW_REQUIRED",
        "A current exact channel metadata confirmation is required."
      );
    case "conflict":
      return sendError(
        request,
        reply,
        409,
        create ? "IDEMPOTENCY_CONFLICT" : "CONFLICT",
        "Channel metadata request conflict."
      );
  }
}
function hasQuery(request: FastifyRequest) {
  return Object.keys(request.query as Record<string, unknown>).length > 0;
}
function validId(id: string | undefined): id is string {
  return !!id && !!id.trim() && !id.includes("\u0000");
}
function actor(request: FastifyRequest) {
  return {
    workspaceId: request.requestContext!.workspaceId,
    actorId: request.requestContext!.actorId,
    correlationId: request.correlationId
  };
}
function confirmedActor(request: FastifyRequest) {
  return {
    ...actor(request),
    verifiedRole: getVerifiedWorkspaceMembershipRole(request) as ChannelRole
  };
}
const requireVerifiedRole: onRequestHookHandler = (request, reply, done) => {
  if (!isChannelRole(getVerifiedWorkspaceMembershipRole(request))) {
    sendError(
      request,
      reply,
      403,
      "FORBIDDEN",
      "Verified owner or admin membership is required."
    );
    return;
  }
  done();
};
function singleHeader(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  const count = request.raw.rawHeaders.filter(
    (key, index) => index % 2 === 0 && key.toLowerCase() === name
  ).length;
  return typeof value === "string" && count === 1 ? value : null;
}
function expectedVersion(request: FastifyRequest): number | null {
  const value = singleHeader(request, "x-resource-version");
  if (!value || !/^[1-9]\d{0,9}$/u.test(value)) return null;
  const version = Number(value);
  return validVersion(version) ? version : null;
}
function confirmationId(request: FastifyRequest): string {
  const value = singleHeader(request, "x-channel-confirmation-id");
  return value && confirmationIdInput.safeParse(value).success
    ? value.toLowerCase()
    : "";
}

export const channelMetadataPlugin: FastifyPluginCallback<Options> = (
  app,
  opts,
  done
) => {
  const { channelMetadataRepository: repository, workspaceContextGuardHook } =
    opts;
  const read = {
    config: { channelMetadataRequestId: true },
    onRequest: [workspaceContextGuardHook, requirePermission(READ)],
    exposeHeadRoute: false
  };
  const write = {
    config: { channelMetadataRequestId: true },
    onRequest: [workspaceContextGuardHook, requirePermission(MANAGE)]
  };
  const confirmedWrite = {
    ...write,
    onRequest: [...write.onRequest, requireVerifiedRole]
  };
  app.addHook("onReady", async () => {
    await repository.assertReady();
  });
  installLocalMetadataHttp(app, badRequest, "Channel metadata request failed.");
  app.get<{ Params: Params }>(PATH, read, async (request, reply) => {
    const query = { ...(request.query as Record<string, unknown>) };
    if (Object.hasOwn(query, "limit")) {
      if (
        typeof query.limit !== "string" ||
        !/^[1-9]\d{0,2}$/u.test(query.limit)
      )
        return badRequest(request, reply);
      query.limit = Number(query.limit);
    }
    const result = await repository.list(actor(request).workspaceId, query);
    return result ? reply.code(200).send(result) : badRequest(request, reply);
  });
  app.get<{ Params: Params }>(
    PATH + "/:channelConnectionId",
    read,
    async (request, reply) => {
      if (hasQuery(request)) return badRequest(request, reply);
      const id = request.params.channelConnectionId;
      if (!validId(id)) return notFound(request, reply);
      const result = await repository.get(actor(request).workspaceId, id);
      return result ? reply.code(200).send(result) : notFound(request, reply);
    }
  );
  app.post<{ Params: Params; Body: unknown }>(
    PATH + "/confirmations",
    confirmedWrite,
    async (request, reply) => {
      if (hasQuery(request)) return badRequest(request, reply);
      const result = await repository.prepare(
        confirmedActor(request),
        request.body
      );
      return result.outcome === "ok"
        ? reply.code(201).send(result.response)
        : resultError(request, reply, result.outcome);
    }
  );
  app.post<{ Params: Params; Body: unknown }>(
    PATH,
    confirmedWrite,
    async (request, reply) => {
      if (hasQuery(request)) return badRequest(request, reply);
      const key = singleHeader(request, "idempotency-key");
      if (!key) return resultError(request, reply, "invalid_input");
      const result = await repository.create(
        confirmedActor(request),
        request.body,
        confirmationId(request),
        key
      );
      return result.outcome === "ok"
        ? reply.code(201).send(result.response)
        : resultError(request, reply, result.outcome, true);
    }
  );
  app.patch<{ Params: Params; Body: unknown }>(
    PATH + "/:channelConnectionId",
    write,
    async (request, reply) => {
      if (hasQuery(request)) return badRequest(request, reply);
      const id = request.params.channelConnectionId;
      if (!validId(id)) return notFound(request, reply);
      const version = expectedVersion(request);
      if (version === null) return resultError(request, reply, "invalid_input");
      const result = await repository.update(
        actor(request),
        id,
        request.body,
        version
      );
      return result.outcome === "ok"
        ? reply.code(200).send(result.response)
        : resultError(request, reply, result.outcome);
    }
  );
  app.delete<{ Params: Params }>(
    PATH + "/:channelConnectionId",
    confirmedWrite,
    async (request, reply) => {
      if (hasQuery(request) || request.body !== undefined)
        return badRequest(request, reply);
      const id = request.params.channelConnectionId;
      if (!validId(id)) return notFound(request, reply);
      const version = expectedVersion(request);
      if (version === null) return resultError(request, reply, "invalid_input");
      const result = await repository.remove(
        confirmedActor(request),
        id,
        version,
        confirmationId(request)
      );
      return result.outcome === "ok"
        ? reply.code(204).send()
        : resultError(request, reply, result.outcome);
    }
  );
  done();
};
