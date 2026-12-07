import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import { BadRequestError } from "../../common/errors/AppError.js";
import { normalizeEssayText } from "../../common/utils/essay-text.util.js";
import {
  applyTextReplacementSuggestion,
  assertRevisionInvariants,
  createInitialSuggestDoc,
  extractDocSuggestionIds,
  stripInserted,
  validateSuggestDocStructure,
  type SuggestDoc,
  type SuggestionMetadataInput,
} from "./writing-revision.util.js";

function makeSuggestion(
  sid: string,
  overrides: Partial<SuggestionMetadataInput> = {}
): SuggestionMetadataInput {
  return {
    sid,
    kind: "replace",
    authorId: new mongoose.Types.ObjectId(),
    authorRole: "teacher",
    authorName: "Cô Lan",
    status: "pending",
    createdAt: new Date("2026-12-07T00:00:00.000Z"),
    ...overrides,
  };
}

describe("createInitialSuggestDoc & stripInserted", () => {
  it("round-trips messy essay through normalizeEssayText, createInitialSuggestDoc, and assertRevisionInvariants", () => {
    const rawEssay =
      "   \r\n  First paragraph line 1.\rLine 2.\n   \t  \n\n\n\nSecond paragraph here.\r\n\r\n  ";
    const baseText = normalizeEssayText(rawEssay);
    const doc = createInitialSuggestDoc(baseText);

    expect(stripInserted(doc)).toBe(baseText);
    expect(() =>
      assertRevisionInvariants({ docJson: doc, baseText, suggestions: [] })
    ).not.toThrow();
  });

  it("handles empty baseText cleanly", () => {
    const doc = createInitialSuggestDoc("");
    expect(stripInserted(doc)).toBe("");
    expect(() =>
      assertRevisionInvariants({ docJson: doc, baseText: "", suggestions: [] })
    ).not.toThrow();
  });

  it("skips text nodes with suggestionInsert and keeps text nodes with suggestionDelete", () => {
    const doc: SuggestDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "She " },
            {
              type: "text",
              text: "go",
              marks: [{ type: "suggestionDelete", attrs: { sid: "s1" } }],
            },
            {
              type: "text",
              text: "goes",
              marks: [{ type: "suggestionInsert", attrs: { sid: "s1" } }],
            },
            { type: "text", text: " to school." },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Added sentence.",
              marks: [{ type: "suggestionInsert", attrs: { sid: "s2" } }],
            },
          ],
        },
      ],
    };

    expect(stripInserted(doc)).toBe("She go to school.\n\n");
    expect(normalizeEssayText(stripInserted(doc))).toBe("She go to school.");
    expect(extractDocSuggestionIds(doc)).toEqual(["s1", "s2"]);
  });
});

describe("validateSuggestDocStructure", () => {
  it("rejects disallowed node types such as image or heading", () => {
    const invalidDoc = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Title" }] },
      ],
    };

    expect(() => validateSuggestDocStructure(invalidDoc)).toThrow(BadRequestError);
    try {
      validateSuggestDocStructure(invalidDoc);
    } catch (err) {
      expect((err as BadRequestError).errorCode).toBe("VALIDATION_ERROR");
    }
  });

  it("rejects disallowed mark types such as bold or link", () => {
    const invalidDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Hello", marks: [{ type: "bold" }] }],
        },
      ],
    };

    expect(() => validateSuggestDocStructure(invalidDoc)).toThrow(BadRequestError);
  });

  it("rejects suggestion marks without a non-empty string attrs.sid", () => {
    const invalidDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Hello",
              marks: [{ type: "suggestionInsert", attrs: { sid: "   " } }],
            },
          ],
        },
      ],
    };

    expect(() => validateSuggestDocStructure(invalidDoc)).toThrow(BadRequestError);
  });

  it("rejects documents larger than 200 * 1024 bytes", () => {
    const oversizedDoc = {
      type: "doc",
      content: Array.from({ length: 10 }, () => ({
        type: "paragraph",
        content: [{ type: "text", text: "a".repeat(25_000) }],
      })),
    };

    expect(() => validateSuggestDocStructure(oversizedDoc)).toThrow(BadRequestError);
  });
});

describe("assertRevisionInvariants", () => {
  it("throws BadRequestError VALIDATION_ERROR when stripInserted does not match baseText", () => {
    const doc = createInitialSuggestDoc("Original essay text.");
    expect(() =>
      assertRevisionInvariants({
        docJson: doc,
        baseText: "Tampered essay text.",
        suggestions: [],
      })
    ).toThrow(BadRequestError);
  });

  it("throws when docJson contains a sid missing from suggestions[]", () => {
    const doc: SuggestDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hello " },
            {
              type: "text",
              text: "world",
              marks: [{ type: "suggestionDelete", attrs: { sid: "s-missing" } }],
            },
          ],
        },
      ],
    };

    expect(() =>
      assertRevisionInvariants({
        docJson: doc,
        baseText: "Hello world",
        suggestions: [],
      })
    ).toThrow(BadRequestError);
  });

  it("throws when suggestions[] contains a sid missing from docJson", () => {
    const doc = createInitialSuggestDoc("Hello world");
    expect(() =>
      assertRevisionInvariants({
        docJson: doc,
        baseText: "Hello world",
        suggestions: [makeSuggestion("s-orphan")],
      })
    ).toThrow(BadRequestError);
  });

  it("throws when suggestions[] has duplicate sid or exceeds 500 items", () => {
    const doc: SuggestDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Hello",
              marks: [{ type: "suggestionDelete", attrs: { sid: "s1" } }],
            },
          ],
        },
      ],
    };

    expect(() =>
      assertRevisionInvariants({
        docJson: doc,
        baseText: "Hello",
        suggestions: [makeSuggestion("s1"), makeSuggestion("s1")],
      })
    ).toThrow(BadRequestError);

    const many = Array.from({ length: 501 }, (_, i) => makeSuggestion(`s-${i}`));
    expect(() =>
      assertRevisionInvariants({
        docJson: createInitialSuggestDoc("Hello"),
        baseText: "Hello",
        suggestions: many,
      })
    ).toThrow(BadRequestError);
  });
});

describe("applyTextReplacementSuggestion", () => {
  it("applies replacement across paragraphs/hardBreaks without breaking stripInserted invariant", () => {
    const baseText = "He go to school.\nLine two here.\n\nSecond paragraph has bads grammar.";
    const initialDoc = createInitialSuggestDoc(baseText);

    const firstStart = baseText.indexOf("go");
    const first = applyTextReplacementSuggestion({
      docJson: initialDoc,
      start: firstStart,
      end: firstStart + 2,
      replacementText: "goes",
      sid: "ai-1",
    });

    expect(first.applied).toBe(true);
    expect(first.kind).toBe("replace");
    expect(normalizeEssayText(stripInserted(first.docJson))).toBe(baseText);

    const secondStart = baseText.indexOf("bads");
    const second = applyTextReplacementSuggestion({
      docJson: first.docJson,
      start: secondStart,
      end: secondStart + 4,
      replacementText: "bad",
      sid: "ai-2",
    });

    expect(second.applied).toBe(true);
    expect(normalizeEssayText(stripInserted(second.docJson))).toBe(baseText);
    expect(extractDocSuggestionIds(second.docJson)).toEqual(["ai-1", "ai-2"]);

    // Original initialDoc must not be mutated
    expect(extractDocSuggestionIds(initialDoc)).toEqual([]);

    expect(() =>
      assertRevisionInvariants({
        docJson: second.docJson,
        baseText,
        suggestions: [
          makeSuggestion("ai-1", { authorRole: "ai", kind: "replace" }),
          makeSuggestion("ai-2", { authorRole: "ai", kind: "replace" }),
        ],
      })
    ).not.toThrow();
  });

  it("supports pure deletion when replacementText is empty", () => {
    const baseText = "I very much like it.";
    const doc = createInitialSuggestDoc(baseText);
    const start = baseText.indexOf("very ");

    const res = applyTextReplacementSuggestion({
      docJson: doc,
      start,
      end: start + 5,
      replacementText: "",
      sid: "ai-del",
    });

    expect(res.applied).toBe(true);
    expect(res.kind).toBe("delete");
    expect(normalizeEssayText(stripInserted(res.docJson))).toBe(baseText);
    expect(extractDocSuggestionIds(res.docJson)).toEqual(["ai-del"]);
  });

  it("returns applied=false safely when span is out of bounds or overlaps existing suggestionDelete", () => {
    const baseText = "He go home.";
    const doc = createInitialSuggestDoc(baseText);
    const first = applyTextReplacementSuggestion({
      docJson: doc,
      start: 3,
      end: 5,
      replacementText: "goes",
      sid: "ai-1",
    });

    const overlapping = applyTextReplacementSuggestion({
      docJson: first.docJson,
      start: 3,
      end: 5,
      replacementText: "went",
      sid: "ai-2",
    });
    expect(overlapping.applied).toBe(false);
    expect(extractDocSuggestionIds(overlapping.docJson)).toEqual(["ai-1"]);

    const outOfBounds = applyTextReplacementSuggestion({
      docJson: first.docJson,
      start: 0,
      end: 999,
      replacementText: "x",
      sid: "ai-3",
    });
    expect(outOfBounds.applied).toBe(false);
  });
});
