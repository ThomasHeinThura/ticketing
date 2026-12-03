import { describe, expect, it } from "vitest";
import { createMcpServer, resolveMcpServerBaseUrl } from "./server.js";

describe("resolveMcpServerBaseUrl and createMcpServer (MC-12)", () => {
  it("MC-12: accepts https:// TASKDESK_API_URL outside development", () => {
    expect(
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "https://ticket.example.com/api/",
        NODE_ENV: "production",
      }),
    ).toBe("https://ticket.example.com");

    expect(
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "https://ticket.example.com",
        NODE_ENV: undefined,
      }),
    ).toBe("https://ticket.example.com");
  });

  it("MC-12: refuses http:// or missing TASKDESK_API_URL outside development", () => {
    expect(() =>
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "http://attacker.example",
        NODE_ENV: "production",
      }),
    ).toThrow(/https:\/\//i);

    expect(() =>
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: undefined,
        NODE_ENV: "production",
      }),
    ).toThrow(/TASKDESK_API_URL/);

    expect(() =>
      createMcpServer({
        TASKDESK_API_URL: "http://localhost:1337",
        TASKDESK_API_KEY: "tdk_example",
        NODE_ENV: undefined,
      }),
    ).toThrow(/https:\/\//i);
  });

  it("MC-12: allows http:// and defaults to localhost:1337 only when NODE_ENV=development", () => {
    expect(
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: undefined,
        NODE_ENV: "development",
      }),
    ).toBe("http://localhost:1337");

    expect(
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "http://127.0.0.1:3001/",
        NODE_ENV: "development",
      }),
    ).toBe("http://127.0.0.1:3001");
  });
});
