import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import {
  collectRichDocMediaIds,
  MAX_RICH_DOC_BYTES,
  MAX_RICH_DOC_DEPTH,
  MAX_RICH_DOC_NODES,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  RICH_COLOR_PALETTE,
  RICH_HIGHLIGHT_COLORS,
  RICH_TEXT_COLORS,
  RichDocSchema,
} from "./rich-doc.validation.js";

const VALID_ID_1 = new mongoose.Types.ObjectId().toString();
const VALID_ID_2 = new mongoose.Types.ObjectId().toString();

describe("RICH_COLOR_PALETTE", () => {
  it("exports the locked 10 text colors and 10 highlight colors", () => {
    expect(RICH_TEXT_COLORS).toHaveLength(10);
    expect(RICH_HIGHLIGHT_COLORS).toHaveLength(10);
    expect(RICH_COLOR_PALETTE).toHaveLength(20);
    expect(RICH_TEXT_COLORS).toContain("#1749b8");
    expect(RICH_TEXT_COLORS).toContain("#b83b14");
    expect(RICH_HIGHLIGHT_COLORS).toContain("#fef08a");
  });
});

describe("RichDocSchema", () => {
  it("accepts valid rich nodes including codeBlock, table, image, link, textStyle and highlight", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 2, textAlign: "center", lineHeight: "1.4" },
          content: [{ type: "text", text: "Section Title" }],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Styled text",
              marks: [
                { type: "bold" },
                { type: "italic" },
                { type: "underline" },
                { type: "strike" },
                { type: "code" },
                { type: "textStyle", attrs: { color: "#1749B8", backgroundColor: "#FEF08A", fontSize: "16px" } },
                { type: "highlight", attrs: { color: "#b9d7ff" } },
                { type: "link", attrs: { href: "https://ieltslovers.vn/guide" } },
              ],
            },
            { type: "hardBreak" },
            { type: "text", text: "Default highlight", marks: [{ type: "highlight" }] },
          ],
        },
        { type: "horizontalRule" },
        {
          type: "codeBlock",
          content: [{ type: "text", text: "const x = 1;" }],
        },
        {
          type: "image",
          attrs: { mediaId: VALID_ID_1, alt: "Chart", caption: "Figure 1", widthPct: 80 },
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Col A" }] }],
                },
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Col B" }] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Val A" }] }],
                },
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Val B" }] }],
                },
              ],
            },
          ],
        },
      ],
    };

    expect(RichDocSchema.safeParse(doc).success).toBe(true);
  });

  it("rejects unknown node types and unknown mark types", () => {
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "script", content: [] }],
      }).success
    ).toBe(false);

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "bad", marks: [{ type: "onclick" }] }],
          },
        ],
      }).success
    ).toBe(false);
  });

  it("rejects image nodes without valid 24-hex mediaId or with data:/blob:/javascript:/http: src", () => {
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "image", attrs: { alt: "missing mediaId" } }],
      }).success
    ).toBe(false);

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "image", attrs: { mediaId: "not-hex" } }],
      }).success
    ).toBe(false);

    for (const badSrc of [
      "data:image/png;base64,AAAA",
      "blob:https://example.com/123",
      "javascript:alert(1)",
      "http://insecure.example.com/a.png",
    ]) {
      expect(
        RichDocSchema.safeParse({
          type: "doc",
          content: [{ type: "image", attrs: { mediaId: VALID_ID_1, src: badSrc } }],
        }).success
      ).toBe(false);
    }
  });

  it("rejects non-http(s) link hrefs", () => {
    for (const badHref of ["javascript:alert(1)", "data:text/html,<script>", "ftp://example.com"]) {
      expect(
        RichDocSchema.safeParse({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "click", marks: [{ type: "link", attrs: { href: badHref } }] }],
            },
          ],
        }).success
      ).toBe(false);
    }
  });

  it("rejects colors outside RICH_COLOR_PALETTE on textStyle and highlight", () => {
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "bad color",
                marks: [{ type: "textStyle", attrs: { color: "#ff00ff" } }],
              },
            ],
          },
        ],
      }).success
    ).toBe(false);

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "bad bg",
                marks: [{ type: "textStyle", attrs: { backgroundColor: "#123456" } }],
              },
            ],
          },
        ],
      }).success
    ).toBe(false);

    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "bad hl",
                marks: [{ type: "highlight", attrs: { color: "yellow" } }],
              },
            ],
          },
        ],
      }).success
    ).toBe(false);
  });

  it("rejects tables exceeding 30 rows or 12 columns", () => {
    const okRows = Array.from({ length: MAX_TABLE_ROWS }, () => ({
      type: "tableRow",
      content: Array.from({ length: MAX_TABLE_COLS }, () => ({
        type: "tableCell",
        content: [{ type: "paragraph" }],
      })),
    }));
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "table", content: okRows }],
      }).success
    ).toBe(true);

    const tooManyRows = Array.from({ length: MAX_TABLE_ROWS + 1 }, () => ({
      type: "tableRow",
      content: [{ type: "tableCell", content: [{ type: "paragraph" }] }],
    }));
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "table", content: tooManyRows }],
      }).success
    ).toBe(false);

    const tooManyCols = [
      {
        type: "tableRow",
        content: Array.from({ length: MAX_TABLE_COLS + 1 }, () => ({
          type: "tableCell",
          content: [{ type: "paragraph" }],
        })),
      },
    ];
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "table", content: tooManyCols }],
      }).success
    ).toBe(false);

    const tooManyColspan = [
      {
        type: "tableRow",
        content: [
          { type: "tableCell", attrs: { colspan: MAX_TABLE_COLS + 1 }, content: [{ type: "paragraph" }] },
        ],
      },
    ];
    expect(
      RichDocSchema.safeParse({
        type: "doc",
        content: [{ type: "table", content: tooManyColspan }],
      }).success
    ).toBe(false);
  });

  it("preserves byte, node count, and depth limits", () => {
    expect(MAX_RICH_DOC_BYTES).toBe(200_000);
    expect(MAX_RICH_DOC_NODES).toBe(5_000);
    expect(MAX_RICH_DOC_DEPTH).toBe(20);
  });
});

describe("collectRichDocMediaIds", () => {
  it("extracts deduplicated valid 24-hex mediaIds from nested image nodes", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "image", attrs: { mediaId: VALID_ID_1 } },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    { type: "image", attrs: { mediaId: VALID_ID_2 } },
                    { type: "image", attrs: { mediaId: VALID_ID_1 } },
                    { type: "image", attrs: { mediaId: "invalid" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    expect(collectRichDocMediaIds(doc)).toEqual([VALID_ID_1, VALID_ID_2]);
    expect(collectRichDocMediaIds(null)).toEqual([]);
    expect(collectRichDocMediaIds(undefined)).toEqual([]);
  });
});
