import { createHash } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { AuditRepository } from "../audit/audit-repository.js";
import { createHttpErrorResponse } from "../error-model.js";
import { IdempotencyRepository } from "../idempotency/idempotency-repository.js";
import type { JsonValue } from "../idempotency/idempotency-types.js";
import { evaluatePermissionGuard } from "../permission-guard.js";
import {
  InvalidPrimarySalesChannelError,
  parseStoreProfileInput
} from "./store-profile-input.js";
import type { StoreProfileRepository } from "./store-profile-repository.js";

const PATH = "/workspaces/:workspaceId/store-profile";
const READ = "nashir.store_profile.read";
const UPDATE = "nashir.store_profile.update";

interface StoreProfilePluginOptions {
  storeProfileRepository: StoreProfileRepository;
  auditRepository: AuditRepository;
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

function authorize(
  request: FastifyRequest<{ Params: { workspaceId: string } }>,
  reply: FastifyReply,
  permission: string
) {
  const ctx = request.requestContext;
  if (
    !ctx ||
    !request.verifiedIdentityContext ||
    ctx.workspaceId !== request.params.workspaceId
  ) {
    sendError(request, reply, 404, "NOT_FOUND", "Resource not found.");
    return null;
  }
  const decision = evaluatePermissionGuard({
    requiredPermission: permission,
    grantedPermissions: ctx.grantedPermissions ?? [],
    requestContext: ctx
  });
  if (!decision.ok) {
    sendError(
      request,
      reply,
      decision.statusCode,
      decision.code,
      decision.message
    );
    return null;
  }
  return ctx;
}

export const storeProfilePlugin: FastifyPluginAsync<
  StoreProfilePluginOptions
> = async (app, opts) => {
  const {
    storeProfileRepository: repository,
    auditRepository,
    workspaceContextGuardHook
  } = opts;
  const routeOpts = { preHandler: [workspaceContextGuardHook] };

  app.get<{ Params: { workspaceId: string } }>(
    PATH,
    routeOpts,
    async (request, reply) => {
      const ctx = authorize(request, reply, READ);
      if (!ctx) return;
      const profile = await repository.get(ctx.workspaceId);
      if (!profile)
        return sendError(
          request,
          reply,
          404,
          "STORE_PROFILE_NOT_FOUND",
          "Resource not found."
        );
      return { data: profile };
    }
  );

  app.put<{ Params: { workspaceId: string }; Body: unknown }>(
    PATH,
    routeOpts,
    async (request, reply) => {
      const ctx = authorize(request, reply, UPDATE);
      if (!ctx) return;
      const input = parseStoreProfileInput(request.body);
      const key = request.headers["idempotency-key"];
      if (
        !input ||
        typeof key !== "string" ||
        key.trim().length < 8 ||
        key.trim().length > 255
      ) {
        return sendError(
          request,
          reply,
          422,
          "VALIDATION_FAILED",
          "Invalid StoreProfile request or Idempotency-Key."
        );
      }
      const scope = {
        workspaceId: ctx.workspaceId,
        actorId: ctx.actorId,
        operationName: "store_profile.upsert",
        idempotencyKey: key.trim()
      };
      const fingerprint = createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex");
      // Reserve, profile write, audit and replay response commit together; no
      // completed profile can be reported as failed merely because replay was not stored.
      try {
        const result = await auditRepository.withTransaction(async (db) => {
          const idempotency = new IdempotencyRepository(db);
          const reserved = await idempotency.reserveIdempotencyRecord({
            ...scope,
            requestFingerprint: fingerprint,
            expiresAt: new Date(Date.now() + 86_400_000).toISOString()
          });
          if (reserved.status === "existing") {
            const record = reserved.record;
            if (
              record.requestFingerprint === fingerprint &&
              record.status === "completed" &&
              record.responseStatusCode === 200
            ) {
              return {
                conflict: false as const,
                response: record.responseBody
              };
            }
            return { conflict: true as const };
          }
          const profile = await repository.upsert(ctx.workspaceId, input, db);
          await auditRepository.createAuditEvent(
            {
              workspaceId: ctx.workspaceId,
              actorId: ctx.actorId,
              action: "store_profile.upserted",
              resourceType: "store_profile",
              resourceId: profile.id,
              correlationId: request.correlationId,
              afterState: {
                id: profile.id,
                status: profile.status,
                submittedFields: Object.keys(input)
              }
            },
            db
          );
          const response = { data: profile } as unknown as JsonValue;
          const completed = await idempotency.markIdempotencyRecordCompleted({
            ...scope,
            responseStatusCode: 200,
            responseBody: response,
            resourceId: profile.id
          });
          if (!completed)
            throw new Error("StoreProfile replay record was not completed");
          return { conflict: false as const, response };
        });
        if (result.conflict)
          return sendError(
            request,
            reply,
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotent request conflict."
          );
        return reply.code(200).send(result.response);
      } catch (error) {
        // withTransaction has already rolled back the row, reservation and audit.
        if (error instanceof InvalidPrimarySalesChannelError) {
          return sendError(
            request,
            reply,
            422,
            "VALIDATION_FAILED",
            "Invalid StoreProfile request."
          );
        }
        throw error;
      }
    }
  );
};
