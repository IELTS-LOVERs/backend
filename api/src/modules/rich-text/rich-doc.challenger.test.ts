import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import {
  MAX_RICH_DOC_BYTES,
  MAX_RICH_DOC_DEPTH,
  MAX_RICH_DOC_NODES,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  RICH_COLOR_PALETTE,
  RichDocSchema,
} from "./rich-doc.validation.js";

const VALID_MEDIA_ID = new mongoose.Types.ObjectId().toString();

function makeDepthDoc(totalDepth: number): Record<string, unknown> {
  // visit(doc, 1) -> root is depth 1; each nested blockquote adds 1 level;
  // innermost paragraph (depth totalDepth - 1) -> text (depth totalDepth)
  let current: Record<string, unknown> = {
    type: "paragraph",
    content: [{ type: "text", text: "leaf" }],
  };
  // paragraph is 1 node, text is 1 node -> height 2
  const wrapperCount = totalDepth - 3; // doc (1) + wrappers + paragraph + text
  for (let i = 0; i < wrapperCount; i += 1) {
    current = {
      type: "blockquote",
      content: [current],
    };
  }
  return {
    type: "doc",
    content: [current],
  };
}

function makeNodeCountDoc(totalNodes: number): Record<string, unknown> {
  // doc (1) + 5 paragraphs (5) + remaining text nodes split across 5 paragraphs (each <= 1500 < 2000)
  const textNeeded = totalNodes - 6;
  const paragraphs: Array<Record<string, unknown>> = [];
  let remaining = textNeeded;
  for (let i = 0; i < 5; i += 1) {
    const count = i < 4 ? Math.floor(textNeeded / 5) : remaining;
    remaining -= count;
    paragraphs.push({
      type: "paragraph",
      content: Array.from({ length: count }, () => ({ type: "text", text: "a" })),
    });
  }
  return {
    type: "doc",
    content: paragraphs,
  };
}

describe("Phase 2 Challenger — RichDocSchema Security & Boundary Probes", () => {
  it("enforces exact table row/column bounds (30x12 accepted; 31x1, 1x13, colspan=13, mixed colspan=13 rejected)", () => {
    const table30x12 = {
      type: "doc",
      content: [
        {
          type: "table",
          content: Array.from({ length: MAX_TABLE_ROWS }, () => ({
            type: "tableRow",
            content: Array.from({ length: MAX_TABLE_COLS }, () => ({
              type: "tableCell",
              content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }],
            })),
          })),
        },
      ],
    };
    expect(RichDocSchema.safeParse(table30x12).success).toBe(true);

    const table31x1 = {
      type: "doc",
      content: [
        {
          type: "table",
          content: Array.from({ length: MAX_TABLE_ROWS + 1 }, () => ({
            type: "tableRow",
            content: [{ type: "tableCell", content: [{ type: "paragraph" }] }],
          })),
        },
      ],
    };
    expect(RichDocSchema.safeParse(table31x1).success).toBe(false);

    const table1x13 = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: Array.from({ length: MAX_TABLE_COLS + 1 }, () => ({
                type: "tableCell",
                content: [{ type: "paragraph" }],
              })),
            },
          ],
        },
      ],
    };
    expect(RichDocSchema.safeParse(table1x13).success).toBe(false);

    const tableColspan13 = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", attrs: { colspan: 13 }, content: [{ type: "paragraph" }] },
              ],
            },
          ],
        },
      ],
    };
    expect(RichDocSchema.safeParse(tableColspan13).success).toBe(false);

    // Mixed colspan summing to 12 accepted vs 13 rejected
    const mixed12 = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableCell", attrs: { colspan: 6 }, content: [{ type: "paragraph" }] },
                ...Array.from({ length: 6 }, () => ({
                  type: "tableCell",
                  content: [{ type: "paragraph" }],
                })),
              ],
            },
          ],
        },
      ],
    };
    expect(RichDocSchema.safeParse(mixed12).success).toBe(true);

    const mixed13 = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableCell", attrs: { colspan: 6 }, content: [{ type: "paragraph" }] },
                ...Array.from({ length: 7 }, () => ({
                  type: "tableCell",
                  content: [{ type: "paragraph" }],
                })),
              ],
            },
          ],
        },
      ],
    };
    expect(RichDocSchema.safeParse(mixed13).success).toBe(false);
  });

  it("rejects image nodes with data:/blob:/javascript:/http: src (case-insensitive) or missing/invalid mediaId", () => {
    for (const badSrc of [
      "data:image/png;base64,iVBOR",
      "DATA:image/svg+xml;base64,PHN2Zz4=",
      "blob:https://ieltslovers.vn/uuid",
      "BLOB:http://localhost:3000/abc",
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "http://cdn.example.com/a.png",
      "HTTP://example.com/a.png",
    ]) {
      expect(
        RichDocSchema.safeParse({
          type: "doc",
          content: [{ type: "image", attrs: { mediaId: VALID_MEDIA_ID, src: badSrc } }],
        }).success
      ).toBe(false);
    }

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "image", attrs: { alt: "no mediaId" } }],
      }).success
    ).toBe(false);

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "image", attrs: { mediaId: "123456789012" } }],
      }).success
    ).toBe(false);

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "image", attrs: { mediaId: VALID_MEDIA_ID, widthPct: 9 } }],
      }).success
    ).toBe(false);

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "image", attrs: { mediaId: VALID_MEDIA_ID, widthPct: 101 } }],
      }).success
    ).toBe(false);
  });

  it("accepts all 20 RICH_COLOR_PALETTE colors and rejects non-palette hex or named colors", () => {
    for (const hex of RICH_COLOR_PALETTE) {
      expect(
        RichDocSchema.safeParse({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "ok",
                  marks: [
                    { type: "textStyle", attrs: { color: hex.toUpperCase(), backgroundColor: hex } },
                    { type: "highlight", attrs: { color: hex } },
                  ],
                },
              ],
            },
          ],
        }).success
      ).toBe(true);
    }

    for (const badColor of ["#123456", "#ff00ff", "#000000", "red", "rgb(23, 73, 184)", ""]) {
      expect(
        RichDocSchema.safeParse({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "bad",
                  marks: [{ type: "textStyle", attrs: { color: badColor } }],
                },
              ],
            },
          ],
        }).success
      ).toBe(false);
    }
  });

  it("preserves codeBlock and enforces exact depth <= 20, nodes <= 5000, and bytes <= 200_000", () => {
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [
          {
            type: "codeBlock",
            attrs: { language: "ts" },
            content: [{ type: "text", text: "const band = 8.5;" }],
          },
        ],
      }).success
    ).toBe(true);

    expect(RichDocSchema.safeParse(makeDepthDoc(MAX_RICH_DOC_DEPTH)).success).toBe(true);
    expect(RichDocSchema.safeParse(makeDepthDoc(MAX_RICH_DOC_DEPTH + 1)).success).toBe(false);

    expect(RichDocSchema.safeParse(makeNodeCountDoc(MAX_RICH_DOC_NODES)).success).toBe(true);
    expect(RichDocSchema.safeParse(makeNodeCountDoc(MAX_RICH_DOC_NODES + 1)).success).toBe(false);

    const oversizedText = "x".repeat(49_000);
    const oversizedDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: oversizedText }] },
        { type: "paragraph", content: [{ type: "text", text: oversizedText }] },
        { type: "paragraph", content: [{ type: "text", text: oversizedText }] },
        { type: "paragraph", content: [{ type: "text", text: oversizedText }] },
        { type: "paragraph", content: [{ type: "text", text: oversizedText }] },
      ],
    };
    expect(JSON.stringify(oversizedDoc).length).toBeGreaterThan(MAX_RICH_DOC_BYTES);
    expect(RichDocSchema.safeParse(oversizedDoc).success).toBe(false);
  });
});
