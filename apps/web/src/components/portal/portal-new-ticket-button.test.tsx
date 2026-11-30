import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PortalNewTicketButton } from "./portal-new-ticket-button";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  getCatalogue: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  Link: ({
    to,
    search,
    children,
    ...props
  }: {
    to: string;
    search?: Record<string, string>;
    children?: import("react").ReactNode;
    [key: string]: unknown;
  }) => (
    <a
      {...props}
      href={`${to}${search && Object.keys(search).length ? `?${new URLSearchParams(search)}` : ""}`}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/fetchers/intake", () => ({
  getPortalCatalogue: mocks.getCatalogue,
}));

vi.mock("@/lib/i18n/portal-translation", () => ({
  usePortalTranslation: () => ({ t: (key: string) => key, i18n: {} }),
}));

const entry = (key: string, projects: string[] = []) => ({
  key,
  name: key,
  group: "General",
  projects: projects.map((name) => ({ key: name, name })),
});
const catalogue = (...keys: string[]) => ({
  defaultCustomerVisibility: "organisation",
  requestTypes: keys.map((key) => entry(key)),
});

function renderButton(projectKey?: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <PortalNewTicketButton
        portalUserId="customer-a"
        projectKey={projectKey}
      />
    </QueryClientProvider>,
  );
}

describe("PortalNewTicketButton", () => {
  beforeEach(() => {
    mocks.navigate.mockReset();
    mocks.getCatalogue.mockReset();
  });
  afterEach(cleanup);

  it("offers both paths when the organisation has a general request type", async () => {
    mocks.getCatalogue.mockResolvedValue(
      catalogue("access", "general-support"),
    );
    renderButton();
    expect(
      screen.getByRole("link", { name: "requests.newRequest" }),
    ).toHaveAttribute("href", "/catalogue");
    fireEvent.click(
      await screen.findByRole("button", { name: "requests.newRequestOptions" }),
    );
    expect(
      await screen.findByRole("menuitem", {
        name: "requests.fromRequestType",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "requests.somethingElse" }),
    ).toBeVisible();
  });

  it("opens the catalogue form for the general type from Something else", async () => {
    mocks.getCatalogue.mockResolvedValue({
      defaultCustomerVisibility: "organisation",
      requestTypes: [entry("access"), entry("general-support", ["PRJ"])],
    });
    renderButton("PRJ");
    fireEvent.click(
      await screen.findByRole("button", { name: "requests.newRequestOptions" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "requests.somethingElse" }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/catalogue",
      search: { project: "PRJ", key: "general-support" },
    });
  });

  it("prefers a general type whose workspace the customer can reach when no project is in scope", async () => {
    mocks.getCatalogue.mockResolvedValue({
      defaultCustomerVisibility: "organisation",
      requestTypes: [entry("general-empty"), entry("general-reach", ["PRJ"])],
    });
    renderButton();
    fireEvent.click(
      await screen.findByRole("button", { name: "requests.newRequestOptions" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "requests.somethingElse" }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/catalogue",
      search: { key: "general-reach" },
    });
  });

  it("opens the catalogue from the request-type path and keeps the project scope", async () => {
    mocks.getCatalogue.mockResolvedValue({
      defaultCustomerVisibility: "organisation",
      requestTypes: [entry("general-support", ["PRJ"])],
    });
    renderButton("PRJ");
    expect(
      screen.getByRole("link", { name: "requests.newRequest" }),
    ).toHaveAttribute("href", "/catalogue?project=PRJ");
    fireEvent.click(
      await screen.findByRole("button", { name: "requests.newRequestOptions" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: "requests.fromRequestType",
      }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/catalogue",
      search: { project: "PRJ" },
    });
  });

  it("opens the general type of the workspace that holds the scoped project", async () => {
    mocks.getCatalogue.mockResolvedValue({
      defaultCustomerVisibility: "organisation",
      requestTypes: [
        entry("general-alpha", ["ALPHA"]),
        entry("general-beta", ["BETA"]),
      ],
    });
    renderButton("BETA");
    fireEvent.click(
      await screen.findByRole("button", { name: "requests.newRequestOptions" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "requests.somethingElse" }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/catalogue",
      search: { project: "BETA", key: "general-beta" },
    });
  });

  it("never offers another workspace's general type for a scoped project", async () => {
    mocks.getCatalogue.mockResolvedValue({
      defaultCustomerVisibility: "organisation",
      requestTypes: [entry("general-other", ["OTHER"])],
    });
    renderButton("PRJ");
    await waitFor(() => expect(mocks.getCatalogue).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { name: "requests.newRequestOptions" }),
    ).toBeNull();
  });

  it("hides Something else when the organisation has no general type", async () => {
    mocks.getCatalogue.mockResolvedValue(catalogue("access"));
    renderButton();
    await waitFor(() => expect(mocks.getCatalogue).toHaveBeenCalled());
    expect(
      screen.getByRole("link", { name: "requests.newRequest" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "requests.newRequestOptions" }),
    ).toBeNull();
  });

  it("stays a plain button while the catalogue loads or fails", async () => {
    mocks.getCatalogue.mockRejectedValue(new Error("down"));
    renderButton();
    await waitFor(() => expect(mocks.getCatalogue).toHaveBeenCalled());
    expect(
      screen.getByRole("link", { name: "requests.newRequest" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "requests.newRequestOptions" }),
    ).toBeNull();
  });
});
