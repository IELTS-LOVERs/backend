import { z } from "zod";

export const MAX_RICH_DOC_BYTES = 200_000;
export const MAX_RICH_DOC_NODES = 5_000;
export const MAX_RICH_DOC_DEPTH = 20;
export const MAX_TABLE_ROWS = 30;
export const MAX_TABLE_COLS = 12;

export const RICH_TEXT_COLORS = [
  "#11161f",
  "#3f495a",
  "#5a6577",
  "#1749b8",
  "#0f766e",
  "#145900",
  "#8c4d07",
  "#b83b14",
  "#c9303a",
  "#0b4f63",
] as const;

export const RICH_HIGHLIGHT_COLORS = [
  "#fef08a",
  "#b9d7ff",
  "#9ae2f4",
  "#a9e2d6",
  "#bce0bb",
  "#fae19e",
  "#ffc7a1",
  "#ffc4be",
  "#ffc0d7",
  "#e2e2e2",
] as const;

export const RICH_COLOR_PALETTE = [
  ...RICH_TEXT_COLORS,
  ...RICH_HIGHLIGHT_COLORS,
] as const;

const RICH_COLOR_SET = new Set<string>(RICH_COLOR_PALETTE);

export const ALLOWED_RICH_NODE_TYPES = [
  "doc",
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "blockquote",
  "codeBlock",
  "hardBreak",
  "horizontalRule",
  "text",
  "image",
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
] as const;

const ALLOWED_NODE_SET = new Set<string>(ALLOWED_RICH_NODE_TYPES);

export const ALLOWED_RICH_MARK_TYPES = [
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
  "highlight",
  "textStyle",
  "link",
] as const;

const ALLOWED_MARK_SET = new Set<string>(ALLOWED_RICH_MARK_TYPES);

const OBJECT_ID_REGEX = /^[0-9a-f]{24}$/i;
const FORBIDDEN_IMAGE_SRC_PREFIX_REGEX = /^(?:data:|blob:|javascript:|http:)/i;

export interface RichMarkInput {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface RichNodeInput {
  type: string;
  attrs?: Record<string, unknown>;
  content?: RichNodeInput[];
  marks?: RichMarkInput[];
  text?: string;
}

const RichMarkSchema = z.object({
  type: z.string().min(1).max(32),
  attrs: z.record(z.string(), z.unknown()).optional(),
});

const RichNodeSchema: z.ZodType<RichNodeInput> = z.lazy(() =>
  z.object({
    type: z.string().min(1).max(32),
    attrs: z.record(z.string(), z.unknown()).optional(),
    content: z.array(RichNodeSchema).max(2_000).optional(),
    marks: z.array(RichMarkSchema).max(16).optional(),
    text: z.string().max(50_000).optional(),
  })
) as z.ZodType<RichNodeInput>;

function isAllowedPaletteColor(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string") return false;
  return RICH_COLOR_SET.has(value.trim().toLowerCase());
}

function isAllowedHttpLink(href: unknown): boolean {
  if (typeof href !== "string" || !href.trim()) return false;
  try {
    const parsed = new URL(href.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function validateMark(mark: RichMarkInput, ctx: z.RefinementCtx): void {
  if (!ALLOWED_MARK_SET.has(mark.type)) {
    ctx.addIssue({
      code: "custom",
      message: `Mark định dạng không được hỗ trợ: ${mark.type}.`,
    });
    return;
  }

  const attrs = mark.attrs;
  if (mark.type === "link") {
    if (!isAllowedHttpLink(attrs?.href)) {
      ctx.addIssue({
        code: "custom",
        message: "Liên kết trong nội dung chỉ hỗ trợ http:// hoặc https://.",
      });
    }
    return;
  }

  if (mark.type === "textStyle") {
    if (attrs && !isAllowedPaletteColor(attrs.color)) {
      ctx.addIssue({
        code: "custom",
        message: "Màu chữ không nằm trong bảng màu cho phép.",
      });
    }
    if (attrs && !isAllowedPaletteColor(attrs.backgroundColor)) {
      ctx.addIssue({
        code: "custom",
        message: "Màu nền chữ không nằm trong bảng màu cho phép.",
      });
    }
    return;
  }

  if (mark.type === "highlight") {
    if (attrs && !isAllowedPaletteColor(attrs.color)) {
      ctx.addIssue({
        code: "custom",
        message: "Màu tô sáng không nằm trong bảng màu cho phép.",
      });
    }
  }
}

function validateImageAttrs(
  attrs: Record<string, unknown> | undefined,
  ctx: z.RefinementCtx
): void {
  const mediaId = attrs?.mediaId;
  if (typeof mediaId !== "string" || !OBJECT_ID_REGEX.test(mediaId.trim())) {
    ctx.addIssue({
      code: "custom",
      message: "Ảnh nhúng phải có mediaId hợp lệ.",
    });
  }

  const src = attrs?.src;
  if (src !== undefined && src !== null) {
    if (typeof src !== "string" || FORBIDDEN_IMAGE_SRC_PREFIX_REGEX.test(src.trim())) {
      ctx.addIssue({
        code: "custom",
        message: "URL src không hợp lệ trong tài liệu đã lưu.",
      });
    }
  }

  const alt = attrs?.alt;
  if (alt !== undefined && alt !== null && typeof alt !== "string") {
    ctx.addIssue({
      code: "custom",
      message: "Thuộc tính alt của ảnh không hợp lệ.",
    });
  }

  const caption = attrs?.caption;
  if (caption !== undefined && caption !== null && typeof caption !== "string") {
    ctx.addIssue({
      code: "custom",
      message: "Thuộc tính caption của ảnh không hợp lệ.",
    });
  }

  const widthPct = attrs?.widthPct;
  if (
    widthPct !== undefined &&
    widthPct !== null &&
    (typeof widthPct !== "number" ||
      !Number.isInteger(widthPct) ||
      widthPct < 10 ||
      widthPct > 100)
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Chiều rộng ảnh (widthPct) phải là số nguyên từ 10 đến 100.",
    });
  }
}

function validateTableNode(node: RichNodeInput, ctx: z.RefinementCtx): void {
  const rows = (node.content ?? []).filter((child) => child.type === "tableRow");
  if (rows.length > MAX_TABLE_ROWS) {
    ctx.addIssue({
      code: "custom",
      message: `Bảng vượt quá giới hạn tối đa ${MAX_TABLE_ROWS} hàng.`,
    });
  }

  for (const row of rows) {
    const cells = row.content ?? [];
    let colCount = 0;
    for (const cell of cells) {
      const rawSpan = cell.attrs?.colspan;
      const span =
        typeof rawSpan === "number" && Number.isInteger(rawSpan) && rawSpan >= 1
          ? rawSpan
          : 1;
      colCount += span;
    }
    if (cells.length > MAX_TABLE_COLS || colCount > MAX_TABLE_COLS) {
      ctx.addIssue({
        code: "custom",
        message: `Bảng vượt quá giới hạn tối đa ${MAX_TABLE_COLS} cột.`,
      });
      break;
    }
  }
}

function inspectRichDoc(
  doc: RichNodeInput,
  ctx: z.RefinementCtx
): { nodes: number; depth: number } {
  let nodes = 0;
  let depth = 0;

  const visit = (node: RichNodeInput, level: number) => {
    nodes += 1;
    depth = Math.max(depth, level);

    if (!ALLOWED_NODE_SET.has(node.type)) {
      ctx.addIssue({
        code: "custom",
        message: `Loại phần tử không được hỗ trợ: ${node.type}.`,
      });
    }

    if (node.type === "image") {
      validateImageAttrs(node.attrs, ctx);
    } else if (node.type === "table") {
      validateTableNode(node, ctx);
    }

    for (const mark of node.marks ?? []) {
      validateMark(mark, ctx);
    }

    for (const child of node.content ?? []) {
      visit(child, level + 1);
    }
  };

  visit(doc, 1);
  return { nodes, depth };
}

export const RichDocSchema = z
  .object({
    type: z.literal("doc"),
    content: z.array(RichNodeSchema).max(2_000).optional(),
  })
  .superRefine((doc, ctx) => {
    const { nodes, depth } = inspectRichDoc(doc as RichNodeInput, ctx);
    if (nodes > MAX_RICH_DOC_NODES) {
      ctx.addIssue({
        code: "custom",
        message: `Nội dung định dạng quá lớn (tối đa ${MAX_RICH_DOC_NODES} phần tử).`,
      });
    }
    if (depth > MAX_RICH_DOC_DEPTH) {
      ctx.addIssue({
        code: "custom",
        message: `Nội dung định dạng lồng quá sâu (tối đa ${MAX_RICH_DOC_DEPTH} cấp).`,
      });
    }
    if (JSON.stringify(doc).length > MAX_RICH_DOC_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: "Nội dung định dạng quá lớn (tối đa 200KB).",
      });
    }
  });

export function collectRichDocMediaIds(doc: unknown): string[] {
  if (!doc || typeof doc !== "object") return [];
  const ids = new Set<string>();
  const stack: unknown[] = [doc];
  const seen = new Set<object>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (seen.has(current)) continue;
    seen.add(current);

    const node = current as {
      type?: unknown;
      attrs?: Record<string, unknown>;
      content?: unknown;
    };

    if (node.type === "image" && node.attrs && typeof node.attrs.mediaId === "string") {
      const trimmed = node.attrs.mediaId.trim();
      if (OBJECT_ID_REGEX.test(trimmed)) {
        ids.add(trimmed);
      }
    }

    if (Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i -= 1) {
        stack.push(node.content[i]);
      }
    }
  }

  return [...ids];
}
