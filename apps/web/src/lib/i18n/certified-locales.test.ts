import {
  CERTIFIED_LOCALES,
  selectableLocales,
  supportedLocales,
} from "@i18n/resources";
import { describe, expect, it } from "vitest";
import { resolveLocale } from "./index";

describe("certified locales (#1325)", () => {
  it("offers only certified locales, but keeps a saved hidden one selectable", () => {
    expect(selectableLocales("en-US")).toEqual(["en-US"]);
    expect(selectableLocales()).toEqual([...CERTIFIED_LOCALES]);
    expect(selectableLocales("de-DE")).toEqual(["en-US", "de-DE"]);
  });

  it("only lists locales the app can render", () => {
    for (const locale of CERTIFIED_LOCALES)
      expect(supportedLocales).toContain(locale);
  });

  it("still resolves a saved hidden locale and falls back to English", () => {
    expect(resolveLocale("de-DE", null)).toBe("de-DE");
    expect(resolveLocale("xx-XX", null)).toBe("en-US");
  });
});
