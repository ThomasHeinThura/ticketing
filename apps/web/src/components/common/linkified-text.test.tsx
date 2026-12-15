import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LinkifiedText, linkifyText } from "./linkified-text";

function hrefs(text: string) {
  return linkifyText(text)
    .filter((segment) => segment.type === "link")
    .map((segment) => segment.type === "link" && segment.href);
}

describe("linkifyText", () => {
  it("returns plain text untouched when there is no URL", () => {
    expect(linkifyText("Ship the go-live pack by Friday")).toMatchObject([
      { type: "text", text: "Ship the go-live pack by Friday" },
    ]);
  });

  it("links a bare http and https URL and keeps the text around them", () => {
    expect(
      linkifyText("See http://a.example and https://b.example/x for details"),
    ).toMatchObject([
      { type: "text", text: "See " },
      { type: "link", text: "http://a.example", href: "http://a.example" },
      { type: "text", text: " and " },
      {
        type: "link",
        text: "https://b.example/x",
        href: "https://b.example/x",
      },
      { type: "text", text: " for details" },
    ]);
  });

  it("links uppercase HTTP(S) schemes too", () => {
    expect(hrefs("see HTTPS://A.EXAMPLE/X and Http://b.example now")).toEqual([
      "HTTPS://A.EXAMPLE/X",
      "Http://b.example",
    ]);
  });

  it("keeps SharePoint and GitLab URLs with query strings, hashes and colons intact", () => {
    const sharePoint =
      "https://contoso.sharepoint.com/:f:/g/sites/delivery/EaBcDeFgHiJk?e=xYz12";
    const gitLab = "https://gitlab.com/acme/app/-/issues/42#note_99";
    expect(hrefs(`Spec ${sharePoint} and bug ${gitLab}`)).toEqual([
      sharePoint,
      gitLab,
    ]);
  });

  it("leaves trailing sentence punctuation outside the link", () => {
    expect(hrefs("Read https://a.example/x.")).toEqual(["https://a.example/x"]);
    expect(hrefs("see https://a.example/x, then go")).toEqual([
      "https://a.example/x",
    ]);
    const segments = linkifyText("Wow https://a.example/y!");
    expect(segments.at(-2)).toMatchObject({
      type: "link",
      text: "https://a.example/y",
      href: "https://a.example/y",
    });
    expect(segments.at(-1)).toMatchObject({ type: "text", text: "!" });
  });

  it("keeps balanced brackets in the link but drops unmatched closing ones", () => {
    expect(hrefs("https://en.wikipedia.org/wiki/Project_(management)")).toEqual(
      ["https://en.wikipedia.org/wiki/Project_(management)"],
    );
    const segments = linkifyText("(see https://a.example/x)");
    expect(segments.at(-2)).toMatchObject({
      type: "link",
      text: "https://a.example/x",
      href: "https://a.example/x",
    });
    expect(segments.at(-1)).toMatchObject({ type: "text", text: ")" });
  });

  it("drops the wrappers around <https://…> and **https://…**", () => {
    expect(hrefs("docs <https://a.example/x>")).toEqual([
      "https://a.example/x",
    ]);
    const segments = linkifyText("read **https://a.example/y** now");
    expect(segments[1]).toMatchObject({
      type: "link",
      text: "https://a.example/y",
      href: "https://a.example/y",
    });
    expect(segments[2]).toMatchObject({ type: "text", text: "** now" });
  });

  it("keeps CJK text and Unicode punctuation outside the link", () => {
    expect(
      hrefs("\u8a73\u7d30\u306fhttps://a.example/x\u3092\u53c2\u7167"),
    ).toEqual(["https://a.example/x"]);
    expect(hrefs("：https://a.example/y。")).toEqual(["https://a.example/y"]);
    const segments = linkifyText(" https://a.example/z。、”");
    expect(segments.at(-2)).toMatchObject({
      type: "link",
      text: "https://a.example/z",
      href: "https://a.example/z",
    });
    expect(segments.at(-1)).toMatchObject({ type: "text", text: "。、”" });
    expect(hrefs("“https://a.example/q”")).toEqual(["https://a.example/q"]);
  });

  it("never linkifies non-http(s) schemes", () => {
    for (const text of [
      "javascript:alert(1)",
      "data:text/html,<b>x</b>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "mailto:a@b.example",
    ]) {
      expect(linkifyText(text)).toMatchObject([{ type: "text", text }]);
    }
    expect(hrefs("go to javascript:https://a.example now")).toEqual([
      "https://a.example",
    ]);
  });

  it("treats an unparseable http(s) candidate as plain text", () => {
    expect(linkifyText("visit http:// today")).toMatchObject([
      { type: "text", text: "visit http:// today" },
    ]);
  });

  it("keeps newlines inside the text segments", () => {
    const segments = linkifyText("line one\nhttps://a.example/x\nline three");
    expect(segments[0]).toMatchObject({ type: "text", text: "line one\n" });
    expect(segments[2]).toMatchObject({ type: "text", text: "\nline three" });
  });
});

describe("LinkifiedText", () => {
  it("renders text without a URL as plain text", () => {
    render(
      <LinkifiedText
        text="Nothing to click"
        newTabLabel="opens in a new tab"
      />,
    );
    expect(screen.getByText("Nothing to click")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("renders a URL as a permanently underlined external link", () => {
    render(
      <LinkifiedText
        text="Board pack: https://a.example/pack.pdf is ready"
        newTabLabel="opens in a new tab"
      />,
    );
    const link = screen.getByRole("link", {
      name: /https:\/\/a\.example\/pack\.pdf.*opens in a new tab/,
    });
    expect(link).toHaveAttribute("href", "https://a.example/pack.pdf");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveClass("break-all");
    expect(link).toHaveClass("underline");
    expect(screen.getByText(/Board pack:/)).toBeInTheDocument();
    expect(screen.getByText(/is ready/)).toBeInTheDocument();
  });

  it("announces the new tab to screen readers only", () => {
    render(
      <LinkifiedText
        text="https://a.example/x"
        newTabLabel="opens in a new tab"
      />,
    );
    const link = screen.getByRole("link");
    const announcement = within(link).getByText("(opens in a new tab)");
    expect(announcement).toHaveClass("sr-only");
  });

  it("links every URL in the text", () => {
    render(
      <LinkifiedText
        text="https://a.example/1 then https://a.example/2"
        newTabLabel="opens in a new tab"
      />,
    );
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("leaves dangerous schemes as plain text", () => {
    render(
      <LinkifiedText
        text="run javascript:alert(1) please"
        newTabLabel="opens in a new tab"
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(
      screen.getByText("run javascript:alert(1) please"),
    ).toBeInTheDocument();
  });
});
