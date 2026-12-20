import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { z } from "../../openapi";
import { resolveCallerIdentity } from "../../utils/has-project-reach";
import { findLiveProject } from "../hierarchy.repository";
import { loadRoster } from "./service";

const memberReplayReceipt = z.strictObject({
  __kind: z.literal("project_member_replay"),
  projectId: z.string(),
  personId: z.string(),
  action: z.enum(["added", "updated", "removed"]),
});

export type ProjectMemberReplayReceipt = z.infer<typeof memberReplayReceipt>;
export type ProjectMemberReplayAction = ProjectMemberReplayReceipt["action"];

export function validateProjectMemberReplayReceipt(
  value: unknown,
  input: {
    projectId: string;
    personId: string;
    action: ProjectMemberReplayAction;
  },
): ProjectMemberReplayReceipt | undefined {
  const parsed = memberReplayReceipt.safeParse(value);
  if (!parsed.success) return undefined;
  if (
    parsed.data.projectId !== input.projectId ||
    parsed.data.personId !== input.personId ||
    parsed.data.action !== input.action
  )
    return undefined;
  return parsed.data;
}

function unavailableProjectMemberReplay(): never {
  throw new HTTPException(409, {
    message: "project_member_replay_result_unavailable",
  });
}

async function replayPersonId(
  c: Context,
  action: ProjectMemberReplayAction,
  source: "body" | "path" | "actor",
): Promise<string> {
  if (source === "actor") {
    const identity = await resolveCallerIdentity(c, c.get("userId"));
    if (identity?.personId) return identity.personId;
    unavailableProjectMemberReplay();
  }
  if (source === "path" || action !== "added") {
    const personId = c.req.param("personId");
    if (typeof personId === "string" && personId.length > 0) return personId;
    unavailableProjectMemberReplay();
  }
  const body: unknown = await c.req.json().catch(() => undefined);
  if (
    typeof body === "object" &&
    body !== null &&
    "personId" in body &&
    typeof body.personId === "string" &&
    body.personId.length > 0
  )
    return body.personId;
  unavailableProjectMemberReplay();
}

export function requireProjectMemberOnReplay(
  action: ProjectMemberReplayAction,
  options: { personIdSource?: "body" | "path" | "actor" } = {},
): MiddlewareHandler<{ Variables: { workspaceId: string; userId: string } }> {
  const personIdSource =
    options.personIdSource ?? (action === "added" ? "body" : "path");
  return async (c, next) => {
    await next();
    const replay = c.res;
    if (replay.status !== 200 || !replay.headers.has("idempotent-replayed"))
      return;

    try {
      const projectId = c.req.param("projectId");
      if (!projectId) unavailableProjectMemberReplay();
      const personId = await replayPersonId(c, action, personIdSource);
      const stored: unknown = await replay
        .clone()
        .json()
        .catch(() => undefined);
      if (
        !validateProjectMemberReplayReceipt(stored, {
          projectId,
          personId,
          action,
        })
      )
        unavailableProjectMemberReplay();

      const workspaceId = c.get("workspaceId");
      const project = await findLiveProject(db, workspaceId, projectId);
      if (!project)
        throw new HTTPException(404, { message: "Project not found" });
      const roster = await loadRoster(db, { workspaceId, projectId });

      const headers = new Headers(replay.headers);
      headers.delete("content-length");
      c.res = new Response(JSON.stringify(roster), { status: 200, headers });
    } catch (error) {
      c.header("idempotent-replayed");
      throw error;
    }
  };
}
