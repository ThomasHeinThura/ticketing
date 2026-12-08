import { describe, expect, it } from "vitest";
import { encodeNtfyTitleHeader } from "../../../apps/api/src/notification-preferences/delivery";

describe("encodeNtfyTitleHeader", () => {
  it("keeps plain ASCII titles intact and constructs valid HTTP Headers", () => {
    const encoded = encodeNtfyTitleHeader("Task SUP-12 assigned");
    expect(encoded).toBe("Task SUP-12 assigned");
    expect(() => new Headers({ Title: encoded })).not.toThrow();
  });

  it("strips CR/LF characters from titles", () => {
    const encoded = encodeNtfyTitleHeader("Line 1\r\nInjected: bad\nLine 2");
    expect(encoded).toBe("Line 1 Injected: bad Line 2");
    expect(() => new Headers({ Title: encoded })).not.toThrow();
  });

  it("RFC-2047 UTF-8 Base64-encodes Myanmar, CJK, emoji, and em-dash titles", () => {
    for (const title of ["လက်မှတ်အသစ်", "工单提醒 — 緊急", "Urgent 🔥 ticket"]) {
      const encoded = encodeNtfyTitleHeader(title);
      expect(encoded.startsWith("=?UTF-8?B?")).toBe(true);
      expect(encoded.endsWith("?=")).toBe(true);
      expect(() => new Headers({ Title: encoded })).not.toThrow();
      const b64 = encoded.slice("=?UTF-8?B?".length, -"?=".length);
      expect(Buffer.from(b64, "base64").toString("utf8")).toBe(title);
    }
  });
});
