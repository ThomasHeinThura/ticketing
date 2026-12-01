import { apiFetch } from "@taskdesk/libs";
import { getApiUrl } from "@/fetchers/get-api-url";
import {
  HttpError,
  httpErrorFromResponse,
  readErrorDetail,
} from "@/lib/http-error";

/**
 * The project's Work tab reads (`GET /api/portal/projects/{key}/work`). Kept apart from
 * `projects.ts`, which the portal's first load already ships, so the Work code stays in the
 * lazy chunks that use it.
 */

export type PortalWorkStatus =
  | "received"
  | "need_more_info"
  | "in_progress"
  | "resolved"
  | "declined"
  | "closed"
  | "withdrawn";

/**
 * One card of the work list or board. `submission` cards open the submission page, `direct`
 * cards open `/requests/{ref}`. No assignee or internal field exists (CP-4).
 */
export type PortalWorkCard = {
  ref: string;
  source: "submission" | "direct";
  title: string;
  status: PortalWorkStatus;
  priority: "low" | "medium" | "high" | "urgent" | null;
  typeName: string;
  startDate: string | null;
  dueDate: string | null;
  updatedAt: string;
  createdBy: { name: string | null; isYou: boolean };
  raisedBySupport: boolean;
};

export type PortalWorkList = {
  view: "list";
  items: PortalWorkCard[];
  nextCursor: string | null;
};

export type PortalWorkBoardColumn = {
  status: PortalWorkStatus;
  count: number;
  items: PortalWorkCard[];
  nextCursor: string | null;
};

export type PortalWorkBoard = {
  view: "board";
  columns: PortalWorkBoardColumn[];
};

/** Under the project's detail key, so refreshing the portal's project views refreshes the work. */
export const portalWorkKeys = {
  work: (userId: string, key: string, view: "list" | "board") =>
    ["portal", userId, "projects", "detail", key, "work", view] as const,
};

async function readWork<T>(
  key: string,
  params: Record<string, string | undefined>,
): Promise<T> {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params))
    if (value) query.set(name, value);
  const response = await apiFetch(
    getApiUrl(
      `/portal/projects/${encodeURIComponent(key)}/work?${query.toString()}`,
    ),
    { credentials: "include" },
  );
  if (response.status >= 500)
    throw await httpErrorFromResponse(response, "The request failed");
  if (!response.ok)
    throw new HttpError(
      response.status,
      await readErrorDetail(response, "Failed to load the work"),
    );
  return response.json() as Promise<T>;
}

/** One page of the project's work as a list; pass the previous page's cursor for the next. */
export function getPortalWorkList(key: string, cursor?: string) {
  return readWork<PortalWorkList>(key, { view: "list", cursor });
}

/** Every board column's first cards, or with `more` that one column's next cards. */
export function getPortalWorkBoard(
  key: string,
  more?: { status: PortalWorkStatus; cursor: string },
) {
  return readWork<PortalWorkBoard>(key, { view: "board", ...more });
}
