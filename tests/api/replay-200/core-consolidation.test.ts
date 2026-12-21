import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";
import {
  replaceReplayedResponse,
  replayResultUnavailable,
  revalidateIdempotent200,
} from "../../../apps/api/src/middleware/replay-200";
import { revalidateParked200Replay } from "../../../apps/api/src/middleware/replay-revalidation";

function replayContext(input: {
  body: string;
  status?: number;
  marker?: boolean;
}): Context {
  const response = new Response(input.body, {
    status: input.status ?? 200,
    headers: {
      "content-type": "application/json",
      ...(input.marker === false ? {} : { "idempotent-replayed": "true" }),
    },
  });
  return {
    res: response,
    header(name: string, value?: string) {
      if (value === undefined) response.headers.delete(name);
      else response.headers.set(name, value);
    },
  } as unknown as Context;
}

async function run(
  middleware: (c: Context, next: () => Promise<void>) => Promise<unknown>,
  context: Context,
) {
  await middleware(context, async () => {});
  return context;
}

describe("shared replay revalidation core (L3)", () => {
  it("parked wrapper revalidates exact 200 receipts and keeps the marker on acceptance", async () => {
    const validate = vi.fn();
    const context = await run(
      revalidateParked200Replay(validate),
      replayContext({ body: JSON.stringify({ ok: true }) }),
    );
    expect(validate).toHaveBeenCalledOnce();
    expect(validate.mock.calls[0]?.[1]).toEqual({ ok: true });
    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("parked wrapper skips non-200 statuses entirely, even with the marker", async () => {
    const validate = vi.fn();
    for (const status of [201, 202]) {
      const context = await run(
        revalidateParked200Replay(validate),
        replayContext({ body: "{}", status }),
      );
      expect(context.res.status).toBe(status);
    }
    expect(validate).not.toHaveBeenCalled();
  });

  it("parked wrapper passes undefined for an unparseable body and strips the marker on throw", async () => {
    const validate = vi.fn((_c: unknown, _receipt: unknown) => {
      throw new HTTPException(409, { message: "test_replay_unavailable" });
    });
    const context = replayContext({ body: "not json" });
    await expect(
      run(revalidateParked200Replay(validate), context),
    ).rejects.toMatchObject({ status: 409 });
    expect(validate).toHaveBeenCalledOnce();
    expect(validate.mock.calls[0]?.[1]).toBeUndefined();
    expect(context.res.headers.get("idempotent-replayed")).toBeNull();
  });

  it("parked wrapper strips the marker when the validator denies live access", async () => {
    const validate = vi.fn(() => {
      throw new HTTPException(404, { message: "Not found" });
    });
    const context = replayContext({ body: "{}" });
    await expect(
      run(revalidateParked200Replay(validate), context),
    ).rejects.toMatchObject({ status: 404 });
    expect(context.res.headers.get("idempotent-replayed")).toBeNull();
  });

  it("idempotent200 fails closed on an unparseable receipt and strips the marker", async () => {
    const validate = vi.fn();
    const context = replayContext({ body: "definitely not json" });
    await expect(
      run(
        revalidateIdempotent200(
          () => replayResultUnavailable("test_replay_result_unavailable"),
          validate,
        ),
        context,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: "test_replay_result_unavailable",
    });
    expect(validate).not.toHaveBeenCalled();
    expect(context.res.headers.get("idempotent-replayed")).toBeNull();
  });

  it("idempotent200 skips 202 and revalidates a matching 201", async () => {
    const validate = vi.fn();
    const skipped = await run(
      revalidateIdempotent200(
        () => replayResultUnavailable("test_replay_result_unavailable"),
        validate,
        201,
      ),
      replayContext({ body: "{}", status: 202 }),
    );
    expect(skipped.res.status).toBe(202);
    expect(validate).not.toHaveBeenCalled();

    const accepted = await run(
      revalidateIdempotent200(
        () => replayResultUnavailable("test_replay_result_unavailable"),
        validate,
        201,
      ),
      replayContext({ body: "{}", status: 201 }),
    );
    expect(validate).toHaveBeenCalledOnce();
    expect(accepted.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("idempotent200 fails closed when the parked status is not the expected one", async () => {
    const validate = vi.fn();
    const context = replayContext({ body: "{}", status: 200 });
    await expect(
      run(
        revalidateIdempotent200(
          () => replayResultUnavailable("test_replay_result_unavailable"),
          validate,
          201,
        ),
        context,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(context.res.headers.get("idempotent-replayed")).toBeNull();
  });

  it("responses without the replay marker are never revalidated", async () => {
    const validate = vi.fn();
    await run(
      revalidateParked200Replay(validate),
      replayContext({ body: "{}", marker: false }),
    );
    await run(
      revalidateIdempotent200(
        () => replayResultUnavailable("test_replay_result_unavailable"),
        validate,
      ),
      replayContext({ body: "{}", marker: false }),
    );
    expect(validate).not.toHaveBeenCalled();
  });

  it("replaceReplayedResponse clears Content-Length and preserves the replay marker", () => {
    const response = new Response(JSON.stringify({ rate: { costMinor: 5 } }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-length": "24",
        "idempotent-replayed": "true",
      },
    });
    const context = {
      res: response,
      header(name: string, value?: string) {
        if (value === undefined) response.headers.delete(name);
        else response.headers.set(name, value);
      },
    } as unknown as Context;
    replaceReplayedResponse(context, { stripped: true });
    expect(context.res.status).toBe(200);
    expect(context.res.headers.get("content-length")).toBeNull();
    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });
});
