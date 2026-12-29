import { HTTPException } from "hono/http-exception";
import type { SavedViewEditGrant } from "./assert-can-edit-view";

/** SV-17: a team-lead grant may not widen, narrow or move a shared view's audience. */
export function assertTeamLeadKeepsAudience(
  grant: SavedViewEditGrant,
  view: { visibility: string; sharedWithTeamId: string | null },
  nextVisibility: string,
  nextSharedWithTeamId: string | null,
) {
  if (
    grant === "team_lead" &&
    (nextVisibility !== view.visibility ||
      nextSharedWithTeamId !== view.sharedWithTeamId)
  )
    throw new HTTPException(403, {
      message: "A team lead may not change who a shared view is shared with",
    });
}
