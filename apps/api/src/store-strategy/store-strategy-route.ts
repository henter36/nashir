import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  onRequestHookHandler
} from "fastify";
import { createHttpErrorResponse } from "../error-model.js";
import { evaluatePermissionGuard } from "../permission-guard.js";
import { getVerifiedWorkspaceMembershipRole } from "../workspace-context-guard.js";
import type { StoreStrategicPlanRepository } from "./store-strategy-repository.js";

const PATH = "/workspaces/:workspaceId/store-strategic-plans";
const READ = "nashir.store_strategy.read";
const MANAGE = "nashir.store_strategy.manage";
const APPROVE = "nashir.store_strategy.approve";

interface StrategyPluginOptions {
  storeStrategyRepository: StoreStrategicPlanRepository;
  workspaceContextGuardHook: (
    request: FastifyRequest,
    reply: FastifyReply
  ) => Promise<void>;
}

interface StrategyParams {
  workspaceId: string;
  planId?: string;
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

function invalidRequest(request: FastifyRequest, reply: FastifyReply) {
  return sendError(
    request,
    reply,
    422,
    "VALIDATION_FAILED",
    "Invalid StoreStrategicPlan request."
  );
}

function allowed(request: FastifyRequest, permission: string): boolean {
  const ctx = request.requestContext;
  return Boolean(
    ctx &&
    evaluatePermissionGuard({
      requiredPermission: permission,
      grantedPermissions: ctx.grantedPermissions ?? [],
      requestContext: ctx
    }).ok
  );
}

function requirePermissions(...permissions: string[]): onRequestHookHandler {
  return (request, reply, done) => {
    const ctx = request.requestContext;
    const params = request.params as StrategyParams;
    if (
      !request.localE2eAuth ||
      !request.verifiedIdentityContext ||
      !ctx ||
      ctx.actorId !== request.verifiedIdentityContext.actorId ||
      ctx.workspaceId !== params.workspaceId
    ) {
      notFound(request, reply);
      return;
    }
    if (!permissions.every((permission) => allowed(request, permission))) {
      sendError(request, reply, 403, "FORBIDDEN", "Forbidden.");
      return;
    }
    done();
  };
}

function readProjection(request: FastifyRequest): "approved" | "review" | null {
  const query = request.query as Record<string, unknown>;
  if (Object.keys(query).some((key) => key !== "projection")) return null;
  if (query.projection === undefined || query.projection === "approved")
    return "approved";
  return query.projection === "review" ? "review" : null;
}

export const storeStrategyPlugin: FastifyPluginCallback<
  StrategyPluginOptions
> = (app, opts, done) => {
  const { storeStrategyRepository: repository, workspaceContextGuardHook } =
    opts;
  // These hooks run before body parsing and the data layer. Authentication
  // is the existing app-level onRequest hook; no strategy-specific bypass.
  const readOptions = {
    config: { strategyRequestId: true },
    onRequest: [workspaceContextGuardHook, requirePermissions(READ)],
    exposeHeadRoute: false
  };
  const writeOptions = {
    config: { strategyRequestId: true },
    onRequest: [workspaceContextGuardHook, requirePermissions(MANAGE, READ)]
  };

  app.addHook("onSend", (_request, reply, payload, next) => {
    reply.header("Cache-Control", "no-store");
    next(null, payload);
  });
  // Never pass SQL error detail or JSON parse messages containing private
  // commercial inputs to the shared raw error logger.
  app.setErrorHandler((error, request, reply) => {
    if (
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    )
      return invalidRequest(request, reply);
    request.log.error("Store strategy request failed.");
    return sendError(
      request,
      reply,
      500,
      "INTERNAL_SERVER_ERROR",
      "Internal server error."
    );
  });

  async function readPlan(
    request: FastifyRequest<{ Params: StrategyParams }>,
    reply: FastifyReply
  ) {
    const projection = readProjection(request);
    if (!projection) return invalidRequest(request, reply);
    if (
      projection === "review" &&
      !allowed(request, MANAGE) &&
      !allowed(request, APPROVE)
    )
      return sendError(request, reply, 403, "FORBIDDEN", "Forbidden.");
    const { workspaceId, planId } = request.params;
    const readReview = () =>
      planId
        ? repository.getReview(workspaceId, planId)
        : repository.getLatestReview(workspaceId);
    const readApproved = () =>
      planId
        ? repository.getApproved(workspaceId, planId)
        : repository.getLatestApproved(workspaceId);
    const result = await (projection === "review"
      ? readReview()
      : readApproved());
    if (!result) return notFound(request, reply);
    return reply.code(200).send(result);
  }

  app.get<{ Params: StrategyParams }>(PATH + "/latest", readOptions, readPlan);
  app.get<{ Params: StrategyParams }>(PATH + "/:planId", readOptions, readPlan);

  app.post<{ Params: StrategyParams; Body: unknown }>(
    PATH,
    writeOptions,
    async (request, reply) => {
      const key = request.headers["idempotency-key"];
      if (
        typeof key !== "string" ||
        Object.keys(request.query as Record<string, unknown>).length !== 0
      )
        return invalidRequest(request, reply);
      // Actor and workspace are always taken from verified scoped context, not
      // arbitrary body/query/header identity or role values.
      const ctx = request.requestContext!;
      const result = await repository.createIdempotentDraft({
        workspaceId: ctx.workspaceId,
        actorId: ctx.actorId,
        body: request.body,
        idempotencyKey: key,
        correlationId: request.correlationId
      });
      switch (result.outcome) {
        case "created":
          return reply.code(201).send(result.draft);
        case "invalid_input":
          return invalidRequest(request, reply);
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
  function registerLifecycleAction(
    action: "review" | "approve",
    permission: string
  ) {
    app.post<{
      Params: { workspaceId: string; planId: string };
      Body: unknown;
    }>(
      PATH + "/:planId/" + action,
      {
        config: { strategyRequestId: true },
        onRequest: [
          workspaceContextGuardHook,
          requirePermissions(permission, READ)
        ]
      },
      async (request, reply) => {
        const key = request.headers["idempotency-key"];
        const keyCount = request.raw.rawHeaders.filter(
          (value, index) =>
            index % 2 === 0 && value.toLowerCase() === "idempotency-key"
        ).length;
        if (
          typeof key !== "string" ||
          keyCount !== 1 ||
          Object.keys(request.query as Record<string, unknown>).length !== 0
        )
          return invalidRequest(request, reply);
        const ctx = request.requestContext!;
        const params = {
          workspaceId: ctx.workspaceId,
          actorId: ctx.actorId,
          planId: request.params.planId,
          body: request.body,
          idempotencyKey: key,
          correlationId: request.correlationId
        };
        const result =
          action === "review"
            ? await repository.submitForReview(params)
            : await repository.approve({
                ...params,
                verifiedMembershipRole:
                  getVerifiedWorkspaceMembershipRole(request)
              });
        switch (result.outcome) {
          case "submitted":
          case "approved":
            return reply.code(200).send(result.plan);
          case "invalid_input":
            return invalidRequest(request, reply);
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
          case "version_conflict":
            return sendError(
              request,
              reply,
              409,
              "VERSION_CONFLICT",
              "Plan version, state or required evidence conflicts."
            );
        }
      }
    );
  }

  registerLifecycleAction("review", MANAGE);
  registerLifecycleAction("approve", APPROVE);
  done();
};
