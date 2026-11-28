import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { expect, it, vi } from "vitest";

const accept = vi.hoisted(() => vi.fn());
vi.mock("@/fetchers/invitation/accept-invitation", () => ({ default: accept }));

import useAcceptInvitation from "./use-accept-invitation";

it("refreshes the cached workspace list after an invitation is accepted", async () => {
  accept.mockResolvedValue({ invitation: { workspaceId: "workspace-2" } });
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useAcceptInvitation(), { wrapper });
  await act(() => result.current.mutateAsync({ invitationId: "invite-1" }));
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["workspaces"] });
});
