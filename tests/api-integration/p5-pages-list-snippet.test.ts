/** The page list reads a bounded prefix of the body, and the snippet matches the full-body one. */
import { beforeEach, describe, expect, it } from "vitest";
import { snippetOf } from "../../apps/api/src/pages/logic";
import { resetTestDatabase } from "./helpers/database";
import {
  doc,
  type PageBody,
  type PagesWorld,
  pagesWorld,
} from "./helpers/p5-pages";
import { ensureAgentSession } from "./helpers/pending-deletion";

let w: PagesWorld;

beforeEach(async () => {
  await resetTestDatabase();
  w = await pagesWorld();
  await ensureAgentSession(w.editor.user.id);
});

describe("page list snippet", () => {
  it("returns the same snippet for a very long body", async () => {
    // Many short paragraphs: the body stays valid while its text far exceeds the selected prefix.
    const text = Array.from(
      { length: 400 },
      (_, i) => `alpha  beta gamma ${i}`,
    ).join("\n");
    await w.json<PageBody>(
      await w.call(w.editor.user, w.base(), {
        method: "POST",
        body: { title: "Long page", body: doc(text) },
      }),
      201,
    );
    const list = await w.json<{ pages: { snippet: string }[] }>(
      await w.call(w.editor.user, w.base()),
    );
    expect(list.pages[0]?.snippet).toBe(snippetOf(text));
  });
});
