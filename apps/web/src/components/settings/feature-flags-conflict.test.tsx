import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FeatureConflictError } from "@/fetchers/feature-flags";
import { FeatureFlagsPanel } from "./feature-flags-panel";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  prove: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/format", () => ({ formatDateTime: () => "date" }));
vi.mock("@/fetchers/feature-flags", async (original) => ({
  ...(await original<typeof import("@/fetchers/feature-flags")>()),
  getFeatures: mocks.get,
  patchFeatures: mocks.patch,
}));
vi.mock("@/fetchers/god-mode/instance-users", () => ({
  getScopedFactorStatus: vi.fn(async () => ({
    availableMethods: ["password"],
    enabled: false,
    required: false,
    stepUpRequired: true,
  })),
  getCurrentFactorStatus: vi.fn(),
}));
vi.mock("@/fetchers/god-mode/identity-step-up", () => ({
  proveIdentityOperation: mocks.prove,
}));
afterEach(cleanup);
it("closes the real verification dialog on version conflict, refreshes and restores focus", async () => {
  const row = {
    key: "feature.security_confirmation",
    enabled: true,
    locked: true,
    source: "default",
    defaultEnabled: true,
    version: 0,
    updatedAt: null,
    updatedBy: null,
  };
  mocks.get
    .mockReset()
    .mockResolvedValueOnce([row])
    .mockResolvedValue([{ ...row, version: 1 }]);
  mocks.patch
    .mockReset()
    .mockRejectedValue(new FeatureConflictError("version_conflict"));
  mocks.prove.mockReset().mockResolvedValue("proof");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <FeatureFlagsPanel target={{ level: "instance" }} />
    </QueryClientProvider>,
  );
  const toggle = (await screen.findAllByRole("switch"))[1] as HTMLElement;
  toggle.focus();
  fireEvent.click(toggle);
  fireEvent.change(await screen.findByLabelText("stepUp.password"), {
    target: { value: "test-password" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "signInMethods.confirm" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText("versionConflict")).toBeTruthy();
  await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(toggle).toHaveFocus());
});
