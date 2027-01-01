import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  onRequestHookHandler
} from "fastify";
import { createHttpErrorResponse } from "../error-model.js";
import { evaluatePermissionGuard } from "../permission-guard.js";
import type { DataSourceRepository } from "./data-source-repository.js";

const PATH = "/workspaces/:workspaceId/data-sources";
interface Params {
  workspaceId: string;
  dataSourceId?: string;
}
interface Options {
  dataSourceRepository: DataSourceRepository;
  workspaceContextGuardHook: (
    request: FastifyRequest,
    reply: FastifyReply
  ) => Promise<void>;
}
function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string
) {
  const error = createHttpErrorResponse({
    code,
    message,
    statusCode,
    correlationId: request.correlationId
  });
  return reply.code(error.statusCode).send(error.body);
}
function notFound(request: FastifyRequest, reply: FastifyReply) {
  return sendError(request, reply, 404, "NOT_FOUND", "Resource not found.");
}
function badRequest(request: FastifyRequest, reply: FastifyReply) {
  return sendError(
    request,
    reply,
    400,
    "BAD_REQUEST",
    "Invalid data source request."
  );
}
function invalid(request: FastifyRequest, reply: FastifyReply) {
  return sendError(
    request,
    reply,
    422,
    "VALIDATION_FAILED",
    "Invalid data source metadata."
  );
}
function requirePermission(permission: string): onRequestHookHandler {
  return (request, reply, done) => {
    const ctx = request.requestContext;
    if (
      !request.localE2eAuth ||
      !request.verifiedIdentityContext ||
      ctx?.workspaceId !== (request.params as Params).workspaceId ||
      ctx.actorId !== request.verifiedIdentityContext.actorId
    ) {
      notFound(request, reply);
      return;
    }
    if (
      !evaluatePermissionGuard({
        requiredPermission: permission,
        grantedPermissions: ctx.grantedPermissions ?? [],
        requestContext: ctx
      }).ok
    ) {
      sendError(request, reply, 403, "FORBIDDEN", "Forbidden.");
      return;
    }
    done();
  };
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
function idempotencyKey(request: FastifyRequest): string | null {
  const key = request.headers["idempotency-key"];
  const count = request.raw.rawHeaders.filter(
    (name, index) => index % 2 === 0 && name.toLowerCase() === "idempotency-key"
  ).length;
  return typeof key === "string" &&
    count === 1 &&
    key.trim().length >= 8 &&
    key.trim().length <= 255
    ? key
    : null;
}

export const dataSourcePlugin: FastifyPluginCallback<Options> = (
  app,
  opts,
  done
) => {
  const { dataSourceRepository: repository, workspaceContextGuardHook } = opts;
  const read = {
    config: { dataSourceRequestId: true },
    onRequest: [
      workspaceContextGuardHook,
      requirePermission("nashir.data_sources.read")
    ],
    exposeHeadRoute: false
  };
  const write = {
    config: { dataSourceRequestId: true },
    onRequest: [
      workspaceContextGuardHook,
      requirePermission("nashir.data_sources.manage")
    ]
  };
  app.addHook("onSend", (_request, reply, payload, next) => {
    reply.header("Cache-Control", "no-store");
    next(null, payload);
  });
  app.setErrorHandler((error, request, reply) => {
    if (
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    )
      return badRequest(request, reply);
    request.log.error("Data source metadata request failed.");
    return sendError(
      request,
      reply,
      500,
      "INTERNAL_SERVER_ERROR",
      "Internal server error."
    );
  });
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
    PATH + "/:dataSourceId",
    read,
    async (request, reply) => {
      if (hasQuery(request)) return badRequest(request, reply);
      const id = request.params.dataSourceId;
      if (!validId(id)) return notFound(request, reply);
      const result = await repository.get(actor(request).workspaceId, id);
      return result ? reply.code(200).send(result) : notFound(request, reply);
    }
  );
  app.post<{ Params: Params; Body: unknown }>(
    PATH,
    write,
    async (request, reply) => {
      const key = idempotencyKey(request);
      if (!key || hasQuery(request)) return badRequest(request, reply);
      const result = await repository.create({
        ...actor(request),
        idempotencyKey: key,
        body: request.body
      });
      switch (result.outcome) {
        case "ok":
          return reply.code(201).send(result.response);
        case "invalid_input":
          return invalid(request, reply);
        case "not_found":
          return notFound(request, reply);
        case "conflict":
          return sendError(
            request,
            reply,
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotent request conflict."
          );
      }
    }
  );
  app.patch<{ Params: Params; Body: unknown }>(
    PATH + "/:dataSourceId",
    write,
    async (request, reply) => {
      if (hasQuery(request)) return badRequest(request, reply);
      const id = request.params.dataSourceId;
      if (!validId(id)) return notFound(request, reply);
      const result = await repository.update({
        ...actor(request),
        id,
        body: request.body
      });
      switch (result.outcome) {
        case "ok":
          return reply.code(200).send(result.response);
        case "invalid_input":
          return invalid(request, reply);
        case "not_found":
          return notFound(request, reply);
        case "conflict":
          return sendError(
            request,
            reply,
            409,
            "CONFLICT",
            "Data source update conflict."
          );
      }
    }
  );
  app.delete<{ Params: Params }>(
    PATH + "/:dataSourceId",
    write,
    async (request, reply) => {
      if (hasQuery(request) || request.body !== undefined)
        return badRequest(request, reply);
      const id = request.params.dataSourceId;
      if (!validId(id)) return notFound(request, reply);
      const result = await repository.remove({ ...actor(request), id });
      switch (result) {
        case "removed":
          return reply.code(204).send();
        case "not_found":
          return notFound(request, reply);
        // The existing contract has no dedicated dependency-conflict error code.
        case "conflict":
          return sendError(
            request,
            reply,
            409,
            "CONFLICT",
            "Data source is in use."
          );
      }
    }
  );
  done();
};
