import { describe, expect, it } from "vitest";
import { createMcpServer, resolveMcpServerBaseUrl } from "./server.js";

describe("resolveMcpServerBaseUrl and createMcpServer (MC-12)", () => {
  it("MC-12: accepts https:// TASKDESK_API_URL and defaults omitted env to loopback localhost:1337", () => {
    expect(
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "https://ticket.example.com/api/",
      }),
    ).toBe("https://ticket.example.com");

    expect(
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: undefined,
      }),
    ).toBe("http://localhost:1337");

    expect(
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "http://127.0.0.1:3001/",
      }),
    ).toBe("http://127.0.0.1:3001");
  });

  it("MC-12: refuses non-loopback http:// or embedded-credential TASKDESK_API_URL", () => {
    expect(() =>
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "http://attacker.example",
      }),
    ).toThrow(/https:\/\//i);

    expect(() =>
      resolveMcpServerBaseUrl({
        TASKDESK_API_URL: "http://169.254.169.254",
      }),
    ).toThrow(/https:\/\//i);

    expect(() =>
      createMcpServer({
        TASKDESK_API_URL: "https://user:secret@ticket.example.com",
        TASKDESK_API_KEY: "tdk_example",
      }),
    ).toThrow(/credentials/i);
  });
});
