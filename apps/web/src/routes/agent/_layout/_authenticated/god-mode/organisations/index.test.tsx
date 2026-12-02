import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomerOrganisation } from "@/fetchers/god-mode/organisations";
import { headingLevels } from "@/test/headings";
import { renderWithQuery } from "@/test/identity-test-harness";
import { Route } from "./index";

const mocks = vi.hoisted(() => ({ admin: true, read: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: React.ComponentType }) => ({
    options,
    fullPath: "/god-mode/organisations/",
    useSearch: () => ({}),
  }),
  useNavigate: () => vi.fn(),
  Link: ({
    children,
    params: _params,
    to: _to,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    params?: unknown;
    to?: string;
  }) => (
    <a href="/link" {...props}>
      {children}
    </a>
  ),
}));
vi.mock("@/hooks/use-instance-admin-signal", () => ({
  useInstanceAdminSignal: () => mocks.admin,
}));
vi.mock("@/components/god-mode/organisation-profile-editor", () => ({
  OrganisationProfileEditor: () => null,
}));
vi.mock("@/fetchers/god-mode/organisations", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/fetchers/god-mode/organisations")
  >()),
  getOrganisations: (...args: unknown[]) => mocks.read(...args),
}));
vi.mock("react-i18next", async (importOriginal) => {
  const { translate } = await import("@/test/en-translation");
  return {
    ...(await importOriginal<typeof import("react-i18next")>()),
    useTranslation: (namespace: string) => ({
      t: (key: string, options?: Record<string, unknown>) =>
        translate(key.includes(":") ? key : `${namespace}:${key}`, options),
      i18n: { language: "en-US" },
    }),
  };
});

const Component = (
  Route as unknown as { options: { component: React.ComponentType } }
).options.component;

function organisation(
  overrides: Partial<CustomerOrganisation>,
): CustomerOrganisation {
  return {
    id: "org",
    key: "org",
    name: "Org",
    emailDomains: [],
    active: true,
    portalAccess: true,
    defaultCustomerVisibility: "organisation",
    quota: {
      maxProjects: 1,
      maxWorkItems: 1,
      maxStorageBytes: 1,
      maxPortalUsers: 1,
      maxApiRequestsPerMinute: 1,
      maxWebhooks: 1,
    },
    projectDefaults: [],
    profileEtag: "etag",
    catalogue: { organisationId: "org", requestTypeIds: [], etag: "c" },
    assignedRequestTypes: [],
    deletedAt: null,
    purgeAfter: null,
    deletionGeneration: 0,
    deletionOperationId: null,
    createdByWorkspace: null,
    ...overrides,
  } as CustomerOrganisation;
}

beforeEach(() => {
  mocks.admin = true;
  mocks.read.mockResolvedValue({
    data: [
      organisation({
        id: "org-a",
        key: "alpha",
        name: "Alpha",
        createdByWorkspace: { id: "ws-1", name: "Support Desk" },
      }),
      organisation({ id: "org-b", key: "beta", name: "Beta" }),
    ],
    options: [],
    projectDefaultOptions: [],
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("God Mode organisation directory", () => {
  it('renders a "Created by workspace" line with the workspace name or nothing', async () => {
    renderWithQuery(<Component />);
    expect(
      await screen.findByText("Created by workspace: Support Desk"),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/Created by workspace/)).toHaveLength(1);
  });

  it("denies a non-administrator with a level-1 heading without reading organisations", async () => {
    mocks.admin = false;
    renderWithQuery(<Component />);
    expect(
      await screen.findByRole("heading", { name: "Access denied", level: 1 }),
    ).toBeInTheDocument();
    expect(headingLevels()).toEqual([1]);
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
