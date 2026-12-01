import { beforeEach, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock("@taskdesk/libs", () => ({ apiFetch }));
vi.mock("../get-api-url", () => ({
  getApiUrl: (path: string) => `/api/${path}`,
}));

import { getMcpOAuthSettings, listMcpOAuthGrants } from "./mcp-oauth";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });

beforeEach(() => apiFetch.mockReset());

it("rejects a settings body that is not the settings shape", async () => {
  apiFetch.mockResolvedValueOnce(json({}));
  await expect(getMcpOAuthSettings()).rejects.toThrow("malformed");
});

it("rejects a grants body without a grants array", async () => {
  apiFetch.mockResolvedValueOnce(json({}));
  await expect(listMcpOAuthGrants()).rejects.toThrow("malformed");
});
