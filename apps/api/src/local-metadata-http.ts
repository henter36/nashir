import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  onRequestHookHandler
} from "fastify";
import { createHttpErrorResponse } from "./error-model.js";
import { isLocalDatabaseUnavailable } from "./local-database-errors.js";
import { evaluatePermissionGuard } from "./permission-guard.js";

// Common local-only metadata HTTP boundary. The calling plugin still declares
// its exact permission, routes, validation, business errors, and registration gate.
export function sendMetadataError(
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
export function metadataNotFound(request: FastifyRequest, reply: FastifyReply) {
  return sendMetadataError(
    request,
    reply,
    404,
    "NOT_FOUND",
    "Resource not found."
  );
}

export function metadataBadRequest(message: string) {
  return (request: FastifyRequest, reply: FastifyReply) =>
    sendMetadataError(request, reply, 400, "BAD_REQUEST", message);
}

// Must be installed after workspaceContextGuard in each route's onRequest hooks.
export function requireLocalMetadataPermission(
  permission: string
): onRequestHookHandler {
  return (request, reply, done) => {
    const ctx = request.requestContext;
    const params = request.params as { workspaceId: string };
    if (
      !request.localE2eAuth ||
      !request.verifiedIdentityContext ||
      ctx?.workspaceId !== params.workspaceId ||
      ctx.actorId !== request.verifiedIdentityContext.actorId
    ) {
      metadataNotFound(request, reply);
      return;
    }
    if (
      !evaluatePermissionGuard({
        requiredPermission: permission,
        grantedPermissions: ctx.grantedPermissions ?? [],
        requestContext: ctx
      }).ok
    ) {
      sendMetadataError(request, reply, 403, "FORBIDDEN", "Forbidden.");
      return;
    }
    done();
  };
}

export function installLocalMetadataHttp(
  app: FastifyInstance,
  badRequest: ReturnType<typeof metadataBadRequest>,
  logMessage: string
) {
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
    request.log.error(logMessage);
    if (isLocalDatabaseUnavailable(error))
      return sendMetadataError(
        request,
        reply,
        503,
        "SERVICE_UNAVAILABLE",
        "Database service temporarily unavailable. Verify the result before retrying a write."
      );
    return sendMetadataError(
      request,
      reply,
      500,
      "INTERNAL_SERVER_ERROR",
      "Internal server error."
    );
  });
}
