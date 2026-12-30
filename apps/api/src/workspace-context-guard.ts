import type { FastifyReply, FastifyRequest } from "fastify";

import { createHttpErrorResponse } from "./error-model.js";
import type {
  FullyResolvedRequestContext,
  VerifiedIdentityContext
} from "./request-context.js";

export interface WorkspaceMembershipResolverInput {
  actorId: string;
  workspaceId: string;
}

// Exact V1 role identifiers from the existing RBAC authority. A resolver
// without authoritative role data may still verify ordinary membership, but
// it must not invent a role from permissions or request-controlled values.
const WORKSPACE_ROLES = [
  "owner",
  "admin",
  "editor",
  "reviewer",
  "publisher",
  "analyst",
  "viewer"
] as const;

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export type WorkspaceMembershipResolverResult =
  | { outcome: "member"; role?: WorkspaceRole }
  | { outcome: "workspace_not_found" }
  | { outcome: "not_member" }
  | { outcome: "unavailable" };

export type WorkspaceMembershipResolver = (
  input: WorkspaceMembershipResolverInput
) =>
  | Promise<WorkspaceMembershipResolverResult>
  | WorkspaceMembershipResolverResult;

export interface WorkspaceContextGuardHookOptions {
  resolveMembership: WorkspaceMembershipResolver;
  workspaceIdParamName?: string;
}

type WorkspaceContextGuardRequest = FastifyRequest & {
  verifiedIdentityContext?: VerifiedIdentityContext;
  requestContext?: FullyResolvedRequestContext;
  correlationId?: string;
};

interface VerifiedWorkspaceRoleEvidence {
  actorId: string;
  workspaceId: string;
  workspaceIdParamName: string;
  role: WorkspaceRole;
}

// Only the membership guard can create role evidence. Keeping it outside the
// serializable request context also prevents permission enrichment, transitional
// headers, or response DTOs from accidentally granting or disclosing a role.
const verifiedWorkspaceRoles = new WeakMap<
  FastifyRequest,
  VerifiedWorkspaceRoleEvidence
>();

function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return (WORKSPACE_ROLES as readonly unknown[]).includes(value);
}

export function getVerifiedWorkspaceMembershipRole(
  request: FastifyRequest
): WorkspaceRole | undefined {
  const evidence = verifiedWorkspaceRoles.get(request);
  if (!evidence) return undefined;

  const typedRequest = request as WorkspaceContextGuardRequest;
  const identity = resolveVerifiedIdentity(typedRequest);
  const workspace = resolveWorkspaceIdFromRouteParams(
    request,
    evidence.workspaceIdParamName
  );
  if (
    !identity.ok ||
    !workspace.ok ||
    identity.identity.actorId !== evidence.actorId ||
    workspace.workspaceId !== evidence.workspaceId ||
    typedRequest.requestContext?.actorId !== evidence.actorId ||
    typedRequest.requestContext.workspaceId !== evidence.workspaceId
  ) {
    return undefined;
  }
  return evidence.role;
}

const DEFAULT_WORKSPACE_ID_PARAM = "workspaceId";
const SAFE_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  correlationId: string | undefined
): void {
  const response = createHttpErrorResponse({
    code,
    message,
    statusCode,
    correlationId
  });

  reply.code(statusCode).send(response.body);
}

function readRouteParam(request: FastifyRequest, paramName: string): unknown {
  const params = request.params;

  if (
    params === null ||
    params === undefined ||
    typeof params !== "object" ||
    Array.isArray(params)
  ) {
    return undefined;
  }

  return (params as Record<string, unknown>)[paramName];
}

function resolveWorkspaceIdFromRouteParams(
  request: FastifyRequest,
  paramName: string
):
  | { ok: true; workspaceId: string }
  | { ok: false; reason: "missing" | "invalid" } {
  const rawWorkspaceId = readRouteParam(request, paramName);

  if (rawWorkspaceId === undefined || rawWorkspaceId === null) {
    return { ok: false, reason: "missing" };
  }

  if (typeof rawWorkspaceId !== "string") {
    return { ok: false, reason: "invalid" };
  }

  const workspaceId = rawWorkspaceId.trim();

  if (workspaceId.length === 0) {
    return { ok: false, reason: "invalid" };
  }

  if (!SAFE_WORKSPACE_ID_PATTERN.test(workspaceId)) {
    return { ok: false, reason: "invalid" };
  }

  return { ok: true, workspaceId };
}

function resolveVerifiedIdentity(
  request: WorkspaceContextGuardRequest
): { ok: true; identity: VerifiedIdentityContext } | { ok: false } {
  const identity = request.verifiedIdentityContext;

  if (
    identity === undefined ||
    identity === null ||
    typeof identity.actorId !== "string" ||
    identity.actorId.trim().length === 0
  ) {
    return { ok: false };
  }

  return { ok: true, identity: { actorId: identity.actorId.trim() } };
}

export function createWorkspaceContextGuardHook(
  opts: WorkspaceContextGuardHookOptions
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const workspaceIdParamName =
    opts.workspaceIdParamName ?? DEFAULT_WORKSPACE_ID_PARAM;

  return async function workspaceContextGuardHook(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    verifiedWorkspaceRoles.delete(request);
    const typedRequest = request as WorkspaceContextGuardRequest;
    const correlationId = typedRequest.correlationId;

    const identityResult = resolveVerifiedIdentity(typedRequest);
    if (!identityResult.ok) {
      sendError(
        reply,
        401,
        "VERIFIED_IDENTITY_REQUIRED",
        "Verified identity context is required before workspace context resolution.",
        correlationId
      );
      return;
    }

    const workspaceIdResult = resolveWorkspaceIdFromRouteParams(
      request,
      workspaceIdParamName
    );

    if (!workspaceIdResult.ok) {
      if (workspaceIdResult.reason === "missing") {
        sendError(
          reply,
          400,
          "WORKSPACE_ID_REQUIRED",
          "Missing required workspaceId route parameter.",
          correlationId
        );
        return;
      }

      sendError(
        reply,
        400,
        "INVALID_WORKSPACE_ID",
        "Invalid workspaceId route parameter.",
        correlationId
      );
      return;
    }

    let membershipResult: WorkspaceMembershipResolverResult;

    try {
      membershipResult = await opts.resolveMembership({
        actorId: identityResult.identity.actorId,
        workspaceId: workspaceIdResult.workspaceId
      });
    } catch {
      sendError(
        reply,
        503,
        "WORKSPACE_MEMBERSHIP_UNAVAILABLE",
        "Workspace membership lookup is unavailable.",
        correlationId
      );
      return;
    }

    if (
      membershipResult?.outcome === "workspace_not_found" ||
      membershipResult?.outcome === "not_member"
    ) {
      sendError(
        reply,
        404,
        "WORKSPACE_NOT_FOUND",
        "Workspace was not found.",
        correlationId
      );
      return;
    }

    // Unknown/malformed resolver results are unavailable, never members.
    if (
      membershipResult?.outcome !== "member" ||
      (membershipResult.role !== undefined &&
        !isWorkspaceRole(membershipResult.role))
    ) {
      sendError(
        reply,
        503,
        "WORKSPACE_MEMBERSHIP_UNAVAILABLE",
        "Workspace membership lookup is unavailable.",
        correlationId
      );
      return;
    }

    typedRequest.requestContext = {
      actorId: identityResult.identity.actorId,
      workspaceId: workspaceIdResult.workspaceId
    };
    if (membershipResult.role !== undefined) {
      verifiedWorkspaceRoles.set(request, {
        actorId: identityResult.identity.actorId,
        workspaceId: workspaceIdResult.workspaceId,
        workspaceIdParamName,
        role: membershipResult.role
      });
    }
  };
}
