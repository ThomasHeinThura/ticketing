import { z } from "../../openapi";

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
