import { describe, expect, it } from "vitest";
import { redactSourceConfig } from "../../../../apps/api/src/imports/engine/source-config";

describe("source connection config redaction", () => {
  it("preserves ordinary non-secret config exactly", () => {
    const config = {
      baseUrl: "https://source.example.test",
      nested: { z: 1, a: ["x", { b: 2, a: 1 }] },
      enabled: true,
      count: 3,
      empty: null,
    };

    expect(redactSourceConfig(config)).toEqual({ config, inline: {} });
  });

  it("replaces every inline text payload with its UTF-8 byte count", () => {
    const csvText = "external_id,title\n1,Jörg's synthetic row";
    const exportText = '{"synthetic":"export"}';
    const bundleText = "synthetic bundle\nwith unicode ✓";

    expect(
      redactSourceConfig({
        csvText,
        exportText,
        bundleText,
        fixture: "synthetic",
      }),
    ).toEqual({
      config: { fixture: "synthetic" },
      inline: {
        csvText: { bytes: Buffer.byteLength(csvText, "utf8") },
        exportText: { bytes: Buffer.byteLength(exportText, "utf8") },
        bundleText: { bytes: Buffer.byteLength(bundleText, "utf8") },
      },
    });
  });

  it("omits secret-shaped keys without echoing their values", () => {
    const result = redactSourceConfig({
      accessToken: "synthetic-token",
      client_secret: "synthetic-secret",
      password: "synthetic-password",
      credential: "synthetic-credential",
      apiKey: "synthetic-api-key",
      "api-key": "synthetic-api-key",
      authorization: "synthetic-authorization",
      fixture: "synthetic",
    });

    expect(result).toEqual({ config: { fixture: "synthetic" }, inline: {} });
    expect(JSON.stringify(result)).not.toContain("synthetic-token");
    expect(JSON.stringify(result)).not.toContain("synthetic-password");
  });

  it("does not echo malformed non-string inline values", () => {
    expect(
      redactSourceConfig({
        csvText: { unexpected: "object" },
        exportText: 42,
        bundleText: true,
      }),
    ).toEqual({ config: {}, inline: {} });
  });
});
