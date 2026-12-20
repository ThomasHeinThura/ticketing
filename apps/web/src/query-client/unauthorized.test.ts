import type { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const replace = vi.fn();
const probe = vi.fn();

function stubWindow(pathname: string) {
  vi.stubGlobal("window", {
    location: { pathname, search: "", hash: "", replace },
  });
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function flushAsyncWork() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function executeUnauthorizedMutation(client: QueryClient) {
  const { HttpError } = await import("@/lib/http-error");
  return client
    .getMutationCache()
    .build(client, {
      mutationFn: async () => {
        throw new HttpError(401, "refused");
      },
    })
    .execute(undefined);
}

async function expectUnauthorizedMutation(client: QueryClient) {
  await expect(executeUnauthorizedMutation(client)).rejects.toMatchObject({
    status: 401,
  });
}

async function executeUnauthorizedQuery(client: QueryClient, key: string) {
  const { HttpError } = await import("@/lib/http-error");
  return client.fetchQuery({
    queryKey: ["unauthorized-test", key],
    queryFn: async () => {
      throw new HttpError(401, "refused");
    },
    retry: false,
  });
}

beforeEach(() => {
  replace.mockReset();
  probe.mockReset();
  vi.resetModules();
  vi.stubEnv("MODE", "agent");
  vi.stubEnv("VITE_API_URL", "");
  vi.stubGlobal("fetch", probe);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("redirects once when a fetcher throws a plain Error after a real 401 response", async () => {
  stubWindow("/agent/projects/ABC");
  probe.mockResolvedValue(jsonResponse(null));
  const { default: client } = await import("./index");
  const { createApiFetch } = await import("@taskdesk/libs");
  const api = createApiFetch(
    async () => new Response("Unauthorized", { status: 401 }),
    { apiBaseUrl: "http://taskdesk.test/api", agentCsrfToken: false },
  );
  await expect(
    client.fetchQuery({
      queryKey: ["plain-401"],
      queryFn: async () => {
        const response = await api("http://taskdesk.test/api/things");
        throw new Error(await response.text());
      },
      retry: false,
    }),
  ).rejects.toThrow("Unauthorized");

  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(replace).toHaveBeenCalledWith(
    "/auth/sign-in?redirect=%2Fagent%2Fprojects%2FABC",
  );
  expect(probe).toHaveBeenCalledTimes(1);
  expect(probe.mock.calls[0]?.[0]).toBe("/api/auth/get-session");
  expect(probe.mock.calls[0]?.[1]).toMatchObject({
    credentials: "include",
    cache: "no-store",
  });
  expect(
    (probe.mock.calls[0]?.[1] as RequestInit | undefined)?.signal,
  ).toBeInstanceOf(AbortSignal);
});

it("redirects once when a mutation is refused with a real 401", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse(null));
  const { default: client } = await import("./index");

  await expectUnauthorizedMutation(client);

  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(probe).toHaveBeenCalledTimes(1);
});

it("does not redirect from the sign-in page itself", async () => {
  stubWindow("/auth/sign-in");
  const { default: client } = await import("./index");

  await expectUnauthorizedMutation(client);

  expect(replace).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
});

it("does not redirect a stale 401 while the rotated session is live, then redirects a later real 401 once", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValueOnce(jsonResponse({ session: { id: "new" } }));
  const { default: client } = await import("./index");

  await expectUnauthorizedMutation(client);
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  await flushAsyncWork();
  expect(replace).not.toHaveBeenCalled();

  probe.mockResolvedValueOnce(jsonResponse(null));
  await expectUnauthorizedMutation(client);
  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(replace).toHaveBeenCalledWith(
    "/auth/sign-in?redirect=%2Fagent%2Fdashboard",
  );
  expect(probe).toHaveBeenCalledTimes(2);
});

it("waits for an in-flight session rotation before probing the rotated session", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse({ session: { id: "new" } }));
  const { default: client, runSessionRotation } = await import("./index");
  let finishRotation: () => void = () => undefined;
  const rotationSource = new Promise<void>((resolve) => {
    finishRotation = () => resolve();
  });
  const rotationDone = runSessionRotation(() => rotationSource);

  await expectUnauthorizedMutation(client);
  await flushAsyncWork();
  expect(probe).not.toHaveBeenCalled();

  finishRotation();
  await rotationDone;
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  await flushAsyncWork();
  expect(replace).not.toHaveBeenCalled();
});

it("uses the same session-verified path for an agent query 401", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse({ session: { id: "new" } }));
  const { default: client } = await import("./index");

  await expect(executeUnauthorizedQuery(client, "live")).rejects.toMatchObject({
    status: 401,
  });

  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  await flushAsyncWork();
  expect(replace).not.toHaveBeenCalled();
});

it("removes a rejected rotation before a later 401 check", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse(null));
  const { default: client, runSessionRotation } = await import("./index");
  const rotation = runSessionRotation(() =>
    Promise.reject(new Error("rotation failed")),
  );

  await expect(rotation).rejects.toThrow("rotation failed");
  await expectUnauthorizedMutation(client);

  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(probe).toHaveBeenCalledTimes(1);
});

it("fails closed when the probed live session belongs to a different user than the cached identity", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(
    jsonResponse({
      session: { id: "new", userId: "user-b" },
      user: { id: "user-b" },
    }),
  );
  const { default: client } = await import("./index");
  client.setQueryData(["agent-auth", "session"], {
    session: { id: "old", userId: "user-a" },
    user: { id: "user-a" },
  });

  await expectUnauthorizedMutation(client);

  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(probe).toHaveBeenCalledTimes(1);
});

it("fails closed when the cached identity exists but the probed session carries no user id", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse({ session: { id: "new" } }));
  const { default: client } = await import("./index");
  client.setQueryData(["agent-auth", "session"], {
    session: { id: "old", userId: "user-a" },
    user: { id: "user-a" },
  });

  await expectUnauthorizedMutation(client);

  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(probe).toHaveBeenCalledTimes(1);
});

it("does not redirect when the probed session belongs to the same cached user", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(
    jsonResponse({
      session: { id: "new", userId: "user-a" },
      user: { id: "user-a" },
    }),
  );
  const { default: client } = await import("./index");
  client.setQueryData(["agent-auth", "session"], {
    session: { id: "old", userId: "user-a" },
    user: { id: "user-a" },
  });

  await expectUnauthorizedMutation(client);

  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  await flushAsyncWork();
  expect(replace).not.toHaveBeenCalled();
});

it("waits for a pending rotation that rejects, then probes and redirects when the session is gone", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse(null));
  const { default: client, runSessionRotation } = await import("./index");
  let rejectRotation: (error: Error) => void = () => undefined;
  const rotationSource = new Promise<void>((_resolve, reject) => {
    rejectRotation = reject;
  });
  const rotationDone = runSessionRotation(() => rotationSource);
  void rotationDone.catch(() => {});

  await expectUnauthorizedMutation(client);
  await flushAsyncWork();
  expect(probe).not.toHaveBeenCalled();

  rejectRotation(new Error("rotation failed"));
  await expect(rotationDone).rejects.toThrow("rotation failed");
  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(probe).toHaveBeenCalledTimes(1);
});

it.each(["null", "status", "malformed", "rejection"] as const)(
  "fails closed and redirects once when the session probe sees %s",
  async (failure) => {
    stubWindow("/agent/dashboard");
    if (failure === "null") probe.mockResolvedValue(jsonResponse(null));
    else if (failure === "status")
      probe.mockResolvedValue(jsonResponse(null, 401));
    else if (failure === "malformed")
      probe.mockResolvedValue(new Response("not json", { status: 200 }));
    else probe.mockRejectedValue(new Error("probe unavailable"));
    const { default: client } = await import("./index");

    await expectUnauthorizedMutation(client);

    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(probe).toHaveBeenCalledTimes(1);
  },
);

it("uses one session probe for a concurrent burst of 401s", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse(null));
  const { default: client } = await import("./index");

  const mutations = [
    executeUnauthorizedMutation(client),
    executeUnauthorizedMutation(client),
    executeUnauthorizedMutation(client),
  ];
  await Promise.allSettled(mutations);

  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(probe).toHaveBeenCalledTimes(1);
});

it("keeps portal query 401 handling immediate without probing get-session", async () => {
  stubWindow("/projects");
  vi.stubEnv("MODE", "portal");
  const { default: client, portalSessionQueryKey } = await import("./index");
  const { HttpError } = await import("@/lib/http-error");
  client.setQueryData(portalSessionQueryKey, {
    session: { id: "portal-session" },
    user: { id: "customer" },
  });

  await expect(
    client.fetchQuery({
      queryKey: ["portal", "project"],
      queryFn: async () => {
        throw new HttpError(401, "refused");
      },
      retry: false,
    }),
  ).rejects.toMatchObject({ status: 401 });

  expect(client.getQueryData(portalSessionQueryKey)).toBeUndefined();
  expect(replace).toHaveBeenCalledTimes(1);
  expect(replace).toHaveBeenCalledWith("/sign-in?redirect=%2Fprojects");
  await flushAsyncWork();
  expect(probe).not.toHaveBeenCalled();
});
