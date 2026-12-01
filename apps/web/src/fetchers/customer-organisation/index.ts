import { apiFetch } from "@taskdesk/libs";
import { getApiUrl } from "@/fetchers/get-api-url";
import { HttpError, readErrorDetail } from "@/lib/http-error";

export type CustomerVisibility = "private" | "organisation";

/** One row of `GET /workspace/{id}/customer-organisations/manage`; mirrors the API response. */
export type ManagedOrganisation = {
  id: string;
  name: string;
  key: string;
  status: "active" | "suspended";
  defaultCustomerVisibility: CustomerVisibility;
  profileEtag: string;
  portalAccess: boolean;
  createdByWorkspace: boolean;
  editable: boolean;
  identityManaged: boolean;
  projectCount: number;
  customerCount: number;
};

export type ManagedOrganisationList = {
  organisations: ManagedOrganisation[];
  /** The instance switch: false means the server refuses Create. */
  createEnabled: boolean;
};

/** What a workspace write returns: the editable fields, the portal switch and the ETag. */
export type WorkspaceOrganisationProfile = {
  id: string;
  key: string;
  name: string;
  active: boolean;
  portalAccess: boolean;
  defaultCustomerVisibility: CustomerVisibility;
  profileEtag: string;
};

export type WorkspaceOrganisationValues = {
  name: string;
  key: string;
  defaultCustomerVisibility: CustomerVisibility;
};

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
  fallback = "The request failed",
): Promise<T> {
  const response = await apiFetch(getApiUrl(path), {
    method: init.method ?? "GET",
    credentials: "include",
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (!response.ok)
    throw new HttpError(
      response.status,
      await readErrorDetail(response, fallback),
    );
  return response.json() as Promise<T>;
}

const base = (workspaceId: string) =>
  `/workspace/${encodeURIComponent(workspaceId)}/customer-organisations`;

export function listManageableOrganisations(
  workspaceId: string,
): Promise<ManagedOrganisationList> {
  return request(
    `${base(workspaceId)}/manage`,
    {},
    "Failed to load the customer organisations",
  );
}

export async function createWorkspaceOrganisation(
  workspaceId: string,
  body: WorkspaceOrganisationValues,
): Promise<WorkspaceOrganisationProfile> {
  const result = await request<{ data: WorkspaceOrganisationProfile }>(
    base(workspaceId),
    { method: "POST", body },
    "Failed to create the organisation",
  );
  return result.data;
}

/** Sends only the fields given, plus the ETag the edit started from. */
export async function patchWorkspaceOrganisation(
  workspaceId: string,
  id: string,
  body: Partial<WorkspaceOrganisationValues> & { expectedProfileEtag: string },
): Promise<WorkspaceOrganisationProfile> {
  const result = await request<{ data: WorkspaceOrganisationProfile }>(
    `${base(workspaceId)}/${encodeURIComponent(id)}`,
    { method: "PATCH", body },
    "Failed to save the organisation",
  );
  return result.data;
}

export async function setWorkspaceOrganisationStatus(
  workspaceId: string,
  id: string,
  action: "suspend" | "unsuspend",
  expectedProfileEtag: string,
): Promise<WorkspaceOrganisationProfile> {
  const result = await request<{ data: WorkspaceOrganisationProfile }>(
    `${base(workspaceId)}/${encodeURIComponent(id)}/${action}`,
    { method: "POST", body: { expectedProfileEtag } },
    "Failed to change the organisation status",
  );
  return result.data;
}
