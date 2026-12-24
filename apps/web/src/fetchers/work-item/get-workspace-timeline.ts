import { client } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";

export type WorkspaceTimelineQuery = {
  from: string;
  to: string;
  limit?: number;
  cursor?: string;
  includeUndated?: boolean;
};

export type WorkspaceTimelineResponse = {
  items: Array<{
    id: string;
    key: string;
    title: string;
    projectId: string;
    projectKey: string;
    projectName: string;
    stateId: string;
    stateGroup: string;
    stateColor: string | null;
    startDate: string | null;
    dueDate: string | null;
    assigneeId: string | null;
    assigneeName: string | null;
  }>;
  milestones: Array<{
    id: string;
    projectId: string;
    projectKey: string;
    projectName: string;
    name: string;
    date: string;
  }>;
  milestonesTruncated: boolean;
  nextCursor: string | null;
  outsideRangeCount: number;
  undatedCount: number;
};

export async function getWorkspaceTimeline(
  workspaceId: string,
  query: WorkspaceTimelineQuery,
) {
  const response = await client.workspaces[":workspaceId"].timeline.$get({
    param: { workspaceId },
    query: {
      from: query.from,
      to: query.to,
      limit: String(query.limit ?? 200),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      includeUndated: String(query.includeUndated ?? false) as "true" | "false",
    },
  });
  if (!response.ok)
    throw new HttpError(
      response.status,
      "Unable to load the workspace timeline",
    );
  return (await response.json()) as WorkspaceTimelineResponse;
}
