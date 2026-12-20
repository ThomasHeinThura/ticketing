import { z } from "../../openapi";

const memberReplayReceipt = z.strictObject({
  __kind: z.literal("project_member_replay"),
  projectId: z.string(),
  personId: z.string(),
  action: z.enum(["added", "updated", "removed"]),
  outcome: z.enum(["changed", "noop"]).optional(),
  auditId: z.string().min(1).optional(),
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
  if (
    parsed.data.outcome === "changed"
      ? typeof parsed.data.auditId !== "string" ||
        parsed.data.auditId.length === 0
      : parsed.data.auditId !== undefined
  )
    return undefined;
  return parsed.data;
}
