import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  onRequestHookHandler
} from "fastify";
import { createHttpErrorResponse } from "../error-model.js";
import { evaluatePermissionGuard } from "../permission-guard.js";
import { parseAssetExpectedVersion } from "./asset-metadata-input.js";
import type { AssetMetadataRepository } from "./asset-metadata-repository.js";

const PATH = "/workspaces/:workspaceId/assets";
const READ = "nashir.assets.read";
const MANAGE = "nashir.assets.manage";

interface Options {
  assetMetadataRepository: AssetMetadataRepository;
  workspaceContextGuardHook: (
    request: FastifyRequest,
    reply: FastifyReply
  ) => Promise<void>;
}
interface Params {
  workspaceId: string;
  assetId?: string;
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
    "Invalid asset request."
  );
}
function requirePermission(permission: string): onRequestHookHandler {
  return (request, reply, done) => {
    const ctx = request.requestContext;
    const params = request.params as Params;
    if (
      !request.localE2eAuth ||
      !request.verifiedIdentityContext ||
      ctx?.workspaceId !== params.workspaceId ||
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

function parseListQuery(
  query: Record<string, unknown>
): Record<string, unknown> | null {
  const parsed = { ...query };
  if (Object.hasOwn(parsed, "limit")) {
    const limit = parsed.limit;
    if (typeof limit !== "string" || !/^[1-9]\d{0,2}$/u.test(limit))
      return null;
    parsed.limit = Number(limit);
  }
  // Do not coerce booleans or repeated parameters. Repository performs
  // authoritative strict validation of every supported filter and cursor.
  return parsed;
}

export const assetMetadataPlugin: FastifyPluginCallback<Options> = (
  app,
  opts,
  done
) => {
  const { assetMetadataRepository: repository, workspaceContextGuardHook } =
    opts;
  const readOptions = {
    config: { assetRequestId: true },
    onRequest: [workspaceContextGuardHook, requirePermission(READ)],
    exposeHeadRoute: false
  };
  const writeOptions = {
    config: { assetRequestId: true },
    onRequest: [workspaceContextGuardHook, requirePermission(MANAGE)]
  };
  app.addHook("onSend", (_request, reply, payload, next) => {
    reply.header("Cache-Control", "no-store");
    next(null, payload);
  });
  // Database/JSON parser details may include merchant metadata. Do not log them.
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
    request.log.error("Asset metadata request failed.");
    return sendError(
      request,
      reply,
      500,
      "INTERNAL_SERVER_ERROR",
      "Internal server error."
    );
  });

  app.get<{ Params: Params }>(PATH, readOptions, async (request, reply) => {
    const query = parseListQuery(request.query as Record<string, unknown>);
    if (!query) return badRequest(request, reply);
    const result = await repository.listAssets(
      request.requestContext!.workspaceId,
      query
    );
    return result ? reply.code(200).send(result) : badRequest(request, reply);
  });

  app.get<{ Params: Params }>(
    PATH + "/:assetId",
    readOptions,
    async (request, reply) => {
      const id = request.params.assetId;
      if (Object.keys(request.query as Record<string, unknown>).length)
        return badRequest(request, reply);
      if (!id || id.includes("\u0000")) return notFound(request, reply);
      const result = await repository.getAsset(
        request.requestContext!.workspaceId,
        id
      );
      return result ? reply.code(200).send(result) : notFound(request, reply);
    }
  );

  app.post<{ Params: Params; Body: unknown }>(
    PATH,
    writeOptions,
    async (request, reply) => {
      const key = request.headers["idempotency-key"];
      const keyCount = request.raw.rawHeaders.filter(
        (value, index) =>
          index % 2 === 0 && value.toLowerCase() === "idempotency-key"
      ).length;
      if (
        typeof key !== "string" ||
        keyCount !== 1 ||
        key.trim().length < 8 ||
        key.trim().length > 255 ||
        Object.keys(request.query as Record<string, unknown>).length
      )
        return badRequest(request, reply);
      const ctx = request.requestContext!;
      const result = await repository.createMetadata({
        workspaceId: ctx.workspaceId,
        actorId: ctx.actorId,
        body: request.body,
        idempotencyKey: key,
        correlationId: request.correlationId
      });
      switch (result.outcome) {
        case "created":
          return reply.code(201).send(result.asset);
        case "invalid_input":
          return sendError(
            request,
            reply,
            422,
            "VALIDATION_FAILED",
            "Invalid asset metadata."
          );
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
  app.put<{ Params: Params; Body: unknown }>(
    PATH + "/:assetId",
    writeOptions,
    async (request, reply) => {
      const id = request.params.assetId;
      if (Object.keys(request.query as Record<string, unknown>).length)
        return badRequest(request, reply);
      if (!id || id.includes("\u0000")) return notFound(request, reply);
      const expectedVersion = parseAssetExpectedVersion(
        request.headers["if-match"],
        request.headers["x-resource-version"],
        request.raw.rawHeaders
      );
      if (expectedVersion === null) return badRequest(request, reply);
      const ctx = request.requestContext!;
      const result = await repository.updateMetadata({
        workspaceId: ctx.workspaceId,
        actorId: ctx.actorId,
        assetId: id,
        expectedVersion,
        body: request.body,
        correlationId: request.correlationId
      });
      switch (result.outcome) {
        case "updated":
          return reply.code(200).send(result.asset);
        case "invalid_input":
          return sendError(
            request,
            reply,
            422,
            "VALIDATION_FAILED",
            "Invalid asset metadata."
          );
        case "not_found":
          return notFound(request, reply);
        case "conflict":
          return sendError(
            request,
            reply,
            409,
            "VERSION_CONFLICT",
            "Version conflict."
          );
      }
    }
  );
  done();
};
