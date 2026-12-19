import { describe, expect, it } from "vitest";
import {
  type CreatedDocumentLinkReceipt,
  createdDocumentLinkReceiptMatches,
  replayedCreatedDocumentLink,
  unavailableCreatedDocumentLinkReplay,
} from "../../../apps/api/src/project/document-link-replay";
import { createDocumentLinkBody } from "../../../apps/api/src/project/schema";

const input = createDocumentLinkBody.parse({
  url: "https://docs.example.test/contract.pdf",
  title: "Signed contract",
});

const receipt = replayedCreatedDocumentLink.parse({
  id: "dl-1",
  projectId: "project-1",
  url: "https://docs.example.test/contract.pdf",
  title: "Signed contract",
  kind: "other",
  description: null,
  customerVisible: false,
  createdAt: "2026-12-19T00:00:00.000Z",
  updatedAt: "2026-12-19T00:00:00.000Z",
});

describe("created document link replay receipt", () => {
  it("accepts the exact retained creation defaults for the same project", () => {
    expect(replayedCreatedDocumentLink.safeParse(receipt).success).toBe(true);
    expect(createdDocumentLinkReceiptMatches(input, receipt, "project-1")).toBe(
      true,
    );
  });

  it.each([
    ["another project", { projectId: "project-2" }, "project-1"],
    ["the wrong parent", {}, "project-2"],
    [
      "another address",
      { url: "https://docs.example.test/other.pdf" },
      "project-1",
    ],
    ["another title", { title: "Other" }, "project-1"],
    ["another kind", { kind: "design" }, "project-1"],
    ["another description", { description: "Other" }, "project-1"],
    ["another visibility", { customerVisible: true }, "project-1"],
  ])("refuses %s", (_label, patch, projectId) => {
    const candidate = {
      ...receipt,
      ...patch,
    } as CreatedDocumentLinkReceipt;
    expect(createdDocumentLinkReceiptMatches(input, candidate, projectId)).toBe(
      false,
    );
  });

  it("matches the controller's description and visibility normalization", () => {
    const whitespace = createDocumentLinkBody.parse({
      url: receipt.url,
      title: receipt.title,
      description: "   ",
    });
    expect(
      createdDocumentLinkReceiptMatches(whitespace, receipt, "project-1"),
    ).toBe(true);

    const visible: CreatedDocumentLinkReceipt = {
      ...receipt,
      customerVisible: true,
      kind: "sow",
    };
    const explicit = createDocumentLinkBody.parse({
      url: receipt.url,
      title: receipt.title,
      kind: "sow",
      description: "  note  ",
      customerVisible: true,
    });
    expect(
      createdDocumentLinkReceiptMatches(
        explicit,
        { ...visible, description: "  note  " },
        "project-1",
      ),
    ).toBe(true);
  });

  it("matches a receipt persisted in PostgreSQL's UTF-8 form for the same accepted text", () => {
    const unpaired = "Signed \uD800 contract";
    expect(unpaired).toHaveLength(17);
    const stored = Buffer.from(unpaired, "utf8").toString("utf8");
    expect(stored).not.toBe(unpaired);
    expect(stored).toBe("Signed \uFFFD contract");
    const inputWithUnpaired = createDocumentLinkBody.parse({
      url: receipt.url,
      title: unpaired,
      kind: "contract",
      description: "Note \uD800",
    });
    expect(
      createdDocumentLinkReceiptMatches(
        inputWithUnpaired,
        {
          ...receipt,
          title: stored,
          kind: "contract",
          description: Buffer.from("Note \uD800", "utf8").toString("utf8"),
        },
        "project-1",
      ),
    ).toBe(true);
  });

  it("keeps clean text and paired surrogates exact in both directions", () => {
    const paired = "Contract \uD83D\uDCC4 final";
    const inputWithPaired = createDocumentLinkBody.parse({
      url: receipt.url,
      title: paired,
    });
    expect(Buffer.from(paired, "utf8").toString("utf8")).toBe(paired);
    expect(
      createdDocumentLinkReceiptMatches(
        inputWithPaired,
        { ...receipt, title: paired },
        "project-1",
      ),
    ).toBe(true);
    expect(
      createdDocumentLinkReceiptMatches(
        inputWithPaired,
        { ...receipt, title: "Contract \uFFFD final" },
        "project-1",
      ),
    ).toBe(false);
  });

  it("rejects malformed or extended receipts and fails closed with 409", () => {
    for (const candidate of [
      { ...receipt, extra: true },
      { ...receipt, description: undefined },
      { ...receipt, createdAt: "not-a-date" },
      { id: receipt.id },
    ])
      expect(replayedCreatedDocumentLink.safeParse(candidate).success).toBe(
        false,
      );
    expect(() => unavailableCreatedDocumentLinkReplay()).toThrow(
      expect.objectContaining({
        status: 409,
        message: "document_link_replay_result_unavailable",
      }),
    );
  });
});
