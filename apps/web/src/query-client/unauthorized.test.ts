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
  probe.mockResolvedValueOnce(
    jsonResponse({
      session: { id: "new", userId: "user-a" },
      user: { id: "user-a" },
    }),
  );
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
  probe.mockResolvedValue(
    jsonResponse({
      session: { id: "new", userId: "user-a" },
      user: { id: "user-a" },
    }),
  );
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
  probe.mockResolvedValue(
    jsonResponse({
      session: { id: "new", userId: "user-a" },
      user: { id: "user-a" },
    }),
  );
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

it("treats a probed session carrying no user id as inconclusive when a cached identity exists", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse({ session: { id: "new" } }));
  const { default: client } = await import("./index");
  client.setQueryData(["agent-auth", "session"], {
    session: { id: "old", userId: "user-a" },
    user: { id: "user-a" },
  });

  await expectUnauthorizedMutation(client);

  // A session object without a user id cannot prove absence: the probe is
  // retried once and the tab neither clears nor redirects while it stays
  // inconclusive.
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  await flushAsyncWork();
  expect(replace).not.toHaveBeenCalled();
});

it("treats an identity-free session payload as inconclusive even in a cold tab without a cached identity", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse({ session: {} }));
  const { default: client } = await import("./index");

  await expectUnauthorizedMutation(client);

  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  await flushAsyncWork();
  expect(replace).not.toHaveBeenCalled();
});

it.each([
  [
    "an empty user.id",
    {
      session: { id: "new", userId: "user-a" },
      user: { id: "" },
    },
  ],
  [
    "a whitespace-only user.id",
    {
      session: { id: "new", userId: "user-a" },
      user: { id: "   " },
    },
  ],
  [
    "a non-string user.id",
    {
      session: { id: "new", userId: "user-a" },
      user: { id: 42 },
    },
  ],
  [
    "an empty user.id even when session is null",
    { session: null, user: { id: "" } },
  ],
  [
    "identity fields that disagree",
    {
      session: { id: "new", userId: "user-b" },
      user: { id: "user-a" },
    },
  ],
])(
  "treats a 200 probe with %s as inconclusive instead of identity evidence",
  async (_label, body) => {
    stubWindow("/agent/dashboard");
    probe.mockResolvedValue(jsonResponse(body));
    const { default: client } = await import("./index");
    client.setQueryData(["agent-auth", "session"], {
      session: { id: "old", userId: "user-a" },
      user: { id: "user-a" },
    });

    await expectUnauthorizedMutation(client);

    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    await flushAsyncWork();
    expect(replace).not.toHaveBeenCalled();
  },
);

it.each([
  ["an empty object", {}],
  ["a missing session key", { user: { id: "user-b" } }],
  ["a non-object session", { session: "yes" }],
  ["a null-prototypeless array", []],
  ["a session object missing any user id", { session: {} }],
])(
  "treats the unexpected 200 shape %s as inconclusive instead of confirmed absence",
  async (_label, body) => {
    stubWindow("/agent/dashboard");
    probe.mockResolvedValue(jsonResponse(body));
    const { default: client } = await import("./index");
    client.setQueryData(["agent-auth", "session"], {
      session: { id: "old", userId: "user-a" },
      user: { id: "user-a" },
    });

    await expectUnauthorizedMutation(client);

    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    await flushAsyncWork();
    expect(replace).not.toHaveBeenCalled();
  },
);

it("still confirms absence for a null body and an explicit null session", async () => {
  stubWindow("/agent/dashboard");
  for (const body of [null, { session: null }]) {
    replace.mockClear();
    probe.mockReset();
    probe.mockResolvedValue(jsonResponse(body));
    const { default: client } = await import("./index");

    await expectUnauthorizedMutation(client);

    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(probe).toHaveBeenCalledTimes(1);
    vi.resetModules();
  }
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

it.each([401, 403])(
  "redirects and clears the portal session when the probe confirms absence with status %s",
  async (status) => {
    stubWindow("/agent/dashboard");
    probe.mockResolvedValue(jsonResponse(null, status));
    const { default: client, portalSessionQueryKey } = await import("./index");
    client.setQueryData(portalSessionQueryKey, {
      session: { id: "stale-portal-session" },
      user: { id: "customer" },
    });

    await expectUnauthorizedMutation(client);

    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(client.getQueryData(portalSessionQueryKey)).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
  },
);

it("redirects when the probe confirms a null session on a successful response", async () => {
  stubWindow("/agent/dashboard");
  probe.mockResolvedValue(jsonResponse({ session: null }));
  const { default: client } = await import("./index");

  await expectUnauthorizedMutation(client);

  await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(probe).toHaveBeenCalledTimes(1);
});

it.each(["503", "network"] as const)(
  "retries a transient %s probe failure once and stays when the same user session is live",
  async (failure) => {
    stubWindow("/agent/dashboard");
    if (failure === "503") probe.mockResolvedValueOnce(jsonResponse(null, 503));
    else probe.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    probe.mockResolvedValueOnce(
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

    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    await flushAsyncWork();
    expect(replace).not.toHaveBeenCalled();
  },
);

it.each(["503", "network", "timeout", "malformed"] as const)(
  "does not redirect after a persistently inconclusive %s probe, then redirects a later confirmed 401",
  async (failure) => {
    stubWindow("/agent/dashboard");
    if (failure === "503") probe.mockResolvedValue(jsonResponse(null, 503));
    else if (failure === "network")
      probe.mockRejectedValue(new TypeError("Failed to fetch"));
    else if (failure === "timeout")
      probe.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    else probe.mockResolvedValue(new Response("not json", { status: 200 }));
    const { default: client } = await import("./index");

    await expectUnauthorizedMutation(client);
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    await flushAsyncWork();
    expect(replace).not.toHaveBeenCalled();

    probe.mockReset();
    probe.mockResolvedValue(jsonResponse(null, 401));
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
