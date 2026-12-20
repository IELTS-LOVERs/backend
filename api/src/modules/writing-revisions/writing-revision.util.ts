import { z } from "zod";
import { BadRequestError } from "../../common/errors/AppError.js";
import { normalizeEssayText } from "../../common/utils/essay-text.util.js";
import {
  MAX_RICH_DOC_DEPTH,
  MAX_RICH_DOC_NODES,
} from "../rich-text/rich-doc.validation.js";
import {
  MAX_REVISION_SUGGESTIONS,
  type IWritingSuggestion,
  type SuggestionKind,
} from "./writing-revision.model.js";

export const MAX_SUGGEST_DOC_BYTES = 200 * 1024;

export const ALLOWED_SUGGEST_NODE_TYPES = [
  "doc",
  "paragraph",
  "text",
  "hardBreak",
] as const;

export const ALLOWED_SUGGEST_MARK_TYPES = [
  "suggestionInsert",
  "suggestionDelete",
] as const;

const ALLOWED_SUGGEST_NODE_SET = new Set<string>(ALLOWED_SUGGEST_NODE_TYPES);
const ALLOWED_SUGGEST_MARK_SET = new Set<string>(ALLOWED_SUGGEST_MARK_TYPES);

export interface SuggestMark {
  type: "suggestionInsert" | "suggestionDelete";
  attrs: {
    sid: string;
    [key: string]: unknown;
  };
}

export interface SuggestTextNode {
  type: "text";
  text: string;
  marks?: SuggestMark[];
}

export interface SuggestHardBreakNode {
  type: "hardBreak";
  marks?: SuggestMark[];
}

export type SuggestInlineNode = SuggestTextNode | SuggestHardBreakNode;

export interface SuggestParagraphNode {
  type: "paragraph";
  attrs?: Record<string, unknown>;
  content?: SuggestInlineNode[];
}

export interface SuggestDoc {
  type: "doc";
  content?: SuggestParagraphNode[];
}

interface RawRichMark {
  type: string;
  attrs?: Record<string, unknown>;
}

interface RawRichNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: RawRichNode[];
  marks?: RawRichMark[];
  text?: string;
}

const SuggestMarkSchema = z.object({
  type: z.string().min(1).max(32),
  attrs: z.record(z.string(), z.unknown()).optional(),
});

const SuggestNodeSchema: z.ZodType<RawRichNode> = z.lazy(() =>
  z.object({
    type: z.string().min(1).max(32),
    attrs: z.record(z.string(), z.unknown()).optional(),
    content: z.array(SuggestNodeSchema).max(2_000).optional(),
    marks: z.array(SuggestMarkSchema).max(16).optional(),
    text: z.string().max(50_000).optional(),
  })
) as z.ZodType<RawRichNode>;

const SuggestDocEnvelopeSchema = z.object({
  type: z.literal("doc"),
  content: z.array(SuggestNodeSchema).max(2_000).optional(),
});

export function validateSuggestDocStructure(docJson: unknown): SuggestDoc {
  const parsed = SuggestDocEnvelopeSchema.safeParse(docJson);
  if (!parsed.success) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Tài liệu sửa bài (docJson) không đúng cấu trúc RichDoc.",
      parsed.error.flatten()
    );
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(parsed.data);
  } catch {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Tài liệu sửa bài (docJson) không thể tuần tự hóa."
    );
  }

  if (Buffer.byteLength(serialized, "utf8") > MAX_SUGGEST_DOC_BYTES) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Tài liệu sửa bài vượt quá kích thước tối đa 200KB."
    );
  }

  let nodeCount = 0;
  let maxDepth = 0;

  const visit = (
    node: RawRichNode,
    depth: number,
    parentType: string | null
  ): void => {
    nodeCount += 1;
    if (depth > maxDepth) maxDepth = depth;

    if (nodeCount > MAX_RICH_DOC_NODES) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Tài liệu sửa bài vượt quá ${MAX_RICH_DOC_NODES} phần tử.`
      );
    }
    if (maxDepth > MAX_RICH_DOC_DEPTH) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Tài liệu sửa bài lồng quá ${MAX_RICH_DOC_DEPTH} cấp.`
      );
    }

    if (!ALLOWED_SUGGEST_NODE_SET.has(node.type)) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Loại node không được phép trong Suggest Mode: ${node.type}.`
      );
    }

    if (parentType === null && node.type !== "doc") {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Node gốc của tài liệu sửa bài phải là doc."
      );
    }
    if (parentType === "doc" && node.type !== "paragraph") {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Node con trực tiếp của doc chỉ được là paragraph (nhận ${node.type}).`
      );
    }
    if (
      parentType === "paragraph" &&
      node.type !== "text" &&
      node.type !== "hardBreak"
    ) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Node trong paragraph chỉ được là text hoặc hardBreak (nhận ${node.type}).`
      );
    }

    if (node.type === "text") {
      if (typeof node.text !== "string") {
        throw new BadRequestError(
          "VALIDATION_ERROR",
          "Node text phải có thuộc tính text hợp lệ."
        );
      }
      if (node.content !== undefined) {
        throw new BadRequestError(
          "VALIDATION_ERROR",
          "Node text không được chứa content con."
        );
      }
    }

    if (node.type === "hardBreak" && node.content !== undefined) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Node hardBreak không được chứa content con."
      );
    }

    for (const mark of node.marks ?? []) {
      if (!ALLOWED_SUGGEST_MARK_SET.has(mark.type)) {
        throw new BadRequestError(
          "VALIDATION_ERROR",
          `Mark không được phép trong Suggest Mode: ${mark.type}.`
        );
      }
      const sid = mark.attrs?.sid;
      if (typeof sid !== "string" || sid.trim().length === 0 || sid.length > 128) {
        throw new BadRequestError(
          "VALIDATION_ERROR",
          `Mark ${mark.type} bắt buộc phải có attrs.sid hợp lệ.`
        );
      }
    }

    for (const child of node.content ?? []) {
      visit(child, depth + 1, node.type);
    }
  };

  visit(parsed.data as RawRichNode, 1, null);
  return parsed.data as SuggestDoc;
}

function hasMark(
  node: { marks?: Array<{ type?: unknown }> },
  markType: string
): boolean {
  return Array.isArray(node.marks) && node.marks.some((m) => m.type === markType);
}

export function stripInserted(docJson: unknown): string {
  if (!docJson || typeof docJson !== "object") return "";
  const doc = docJson as { content?: unknown };
  if (!Array.isArray(doc.content)) return "";

  const paragraphs: string[] = [];

  for (const rawParagraph of doc.content) {
    if (!rawParagraph || typeof rawParagraph !== "object") continue;
    const paragraph = rawParagraph as { type?: unknown; content?: unknown };
    if (paragraph.type !== "paragraph") continue;

    let buffer = "";
    if (Array.isArray(paragraph.content)) {
      for (const rawChild of paragraph.content) {
        if (!rawChild || typeof rawChild !== "object") continue;
        const child = rawChild as {
          type?: unknown;
          text?: unknown;
          marks?: Array<{ type?: unknown }>;
        };
        if (child.type === "hardBreak") {
          buffer += "\n";
        } else if (child.type === "text" && typeof child.text === "string") {
          if (hasMark(child, "suggestionInsert")) {
            continue;
          }
          buffer += child.text;
        }
      }
    }
    paragraphs.push(buffer);
  }

  return paragraphs.join("\n\n");
}

export function extractDocSuggestionIds(docJson: unknown): string[] {
  if (!docJson || typeof docJson !== "object") return [];
  const sids = new Set<string>();
  const stack: unknown[] = [docJson];
  const seen = new Set<object>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (seen.has(current)) continue;
    seen.add(current);

    const node = current as {
      marks?: Array<{ type?: unknown; attrs?: Record<string, unknown> }>;
      content?: unknown;
    };

    if (Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (
          (mark.type === "suggestionInsert" || mark.type === "suggestionDelete") &&
          typeof mark.attrs?.sid === "string"
        ) {
          const trimmed = mark.attrs.sid.trim();
          if (trimmed.length > 0) {
            sids.add(trimmed);
          }
        }
      }
    }

    if (Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i -= 1) {
        stack.push(node.content[i]);
      }
    }
  }

  return [...sids];
}

export interface SuggestionMetadataInput {
  sid: string;
  kind?: SuggestionKind;
  authorId?: unknown;
  authorRole?: string;
  authorName?: string;
  comment?: string;
  status?: string;
  createdAt?: Date | string;
  resolvedBy?: unknown;
  resolvedRole?: string;
  resolvedAt?: Date | string;
  aiErrorCategory?: string;
}

export function assertRevisionInvariants(input: {
  docJson: unknown;
  baseText: string;
  suggestions: Array<Pick<IWritingSuggestion, "sid"> | SuggestionMetadataInput>;
}): void {
  const validDoc = validateSuggestDocStructure(input.docJson);

  const strippedNormalized = normalizeEssayText(stripInserted(validDoc));
  if (strippedNormalized !== input.baseText.normalize("NFC")) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Bản gốc sau khi loại bỏ phần chèn (stripInserted) không khớp với baseText."
    );
  }

  if (!Array.isArray(input.suggestions)) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Danh sách suggestions phải là một mảng."
    );
  }

  if (input.suggestions.length > MAX_REVISION_SUGGESTIONS) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      `Số lượng đề xuất sửa không được vượt quá ${MAX_REVISION_SUGGESTIONS}.`
    );
  }

  const listSids = new Set<string>();
  for (const item of input.suggestions) {
    if (!item || typeof item.sid !== "string" || item.sid.trim().length === 0) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Mỗi đề xuất sửa trong suggestions[] phải có sid hợp lệ."
      );
    }
    const sid = item.sid.trim();
    if (listSids.has(sid)) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Trùng lặp sid trong danh sách suggestions: ${sid}.`
      );
    }
    listSids.add(sid);
  }

  const docSids = new Set(extractDocSuggestionIds(validDoc));

  for (const docSid of docSids) {
    if (!listSids.has(docSid)) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Thiếu metadata trong suggestions[] cho sid '${docSid}' đang tồn tại trong docJson.`
      );
    }
  }

  for (const listSid of listSids) {
    if (!docSids.has(listSid)) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Đề xuất sửa '${listSid}' trong suggestions[] không tồn tại trong docJson.`
      );
    }
  }
}

export function createInitialSuggestDoc(baseText: string): SuggestDoc {
  const normalized = normalizeEssayText(baseText);
  if (!normalized) {
    return {
      type: "doc",
      content: [{ type: "paragraph", content: [] }],
    };
  }

  const paragraphs = normalized.split("\n\n").map((paragraphText): SuggestParagraphNode => {
    const lines = paragraphText.split("\n");
    const content: SuggestInlineNode[] = [];
    lines.forEach((line, idx) => {
      if (idx > 0) {
        content.push({ type: "hardBreak" });
      }
      if (line.length > 0) {
        content.push({ type: "text", text: line });
      }
    });
    return { type: "paragraph", content };
  });

  return {
    type: "doc",
    content: paragraphs,
  };
}

export interface ApplyTextReplacementInput {
  docJson: SuggestDoc;
  start: number;
  end: number;
  replacementText: string;
  sid: string;
}

export interface ApplyTextReplacementResult {
  docJson: SuggestDoc;
  applied: boolean;
  kind: SuggestionKind;
}

function buildNormalizedIndexMap(raw: string): { normalized: string; indexMap: number[] } {
  // Mirror normalizeEssayText(raw) while retaining each normalized char's index in `raw`.
  const lfChars: string[] = [];
  const lfIndices: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\r") {
      lfChars.push("\n");
      lfIndices.push(i);
      if (raw[i + 1] === "\n") {
        i += 1;
      }
    } else {
      lfChars.push(ch);
      lfIndices.push(i);
    }
  }

  // Clear whitespace-only lines (/^[ \t]+$/gm -> "")
  const lineCleanedChars: string[] = [];
  const lineCleanedIndices: number[] = [];
  let lineStart = 0;
  while (lineStart <= lfChars.length) {
    let lineEnd = lineStart;
    while (lineEnd < lfChars.length && lfChars[lineEnd] !== "\n") {
      lineEnd += 1;
    }
    const isWhitespaceOnly =
      lineEnd > lineStart &&
      lfChars.slice(lineStart, lineEnd).every((c) => c === " " || c === "\t");
    if (!isWhitespaceOnly) {
      for (let k = lineStart; k < lineEnd; k += 1) {
        lineCleanedChars.push(lfChars[k]);
        lineCleanedIndices.push(lfIndices[k]);
      }
    }
    if (lineEnd < lfChars.length && lfChars[lineEnd] === "\n") {
      lineCleanedChars.push("\n");
      lineCleanedIndices.push(lfIndices[lineEnd]);
    }
    if (lineEnd >= lfChars.length) break;
    lineStart = lineEnd + 1;
  }

  // Collapse 3+ consecutive newlines to 2
  const collapsedChars: string[] = [];
  const collapsedIndices: number[] = [];
  let consecutiveNewlines = 0;
  for (let i = 0; i < lineCleanedChars.length; i += 1) {
    const ch = lineCleanedChars[i];
    if (ch === "\n") {
      consecutiveNewlines += 1;
      if (consecutiveNewlines <= 2) {
        collapsedChars.push(ch);
        collapsedIndices.push(lineCleanedIndices[i]);
      }
    } else {
      consecutiveNewlines = 0;
      collapsedChars.push(ch);
      collapsedIndices.push(lineCleanedIndices[i]);
    }
  }

  // Trim leading and trailing whitespace
  let startIdx = 0;
  while (startIdx < collapsedChars.length && /\s/.test(collapsedChars[startIdx])) {
    startIdx += 1;
  }
  let endIdx = collapsedChars.length;
  while (endIdx > startIdx && /\s/.test(collapsedChars[endIdx - 1])) {
    endIdx -= 1;
  }

  return {
    normalized: collapsedChars.slice(startIdx, endIdx).join(""),
    indexMap: collapsedIndices.slice(startIdx, endIdx),
  };
}

function cloneMarks(marks?: SuggestMark[]): SuggestMark[] | undefined {
  return marks ? marks.map((m) => ({ ...m, attrs: { ...m.attrs } })) : undefined;
}

function cloneDoc(doc: SuggestDoc): SuggestDoc {
  return {
    type: "doc",
    content: (doc.content ?? []).map((p) => ({
      ...p,
      ...(p.attrs ? { attrs: { ...p.attrs } } : {}),
      content: (p.content ?? []).map((child) =>
        child.type === "text"
          ? {
              type: "text",
              text: child.text,
              ...(child.marks ? { marks: cloneMarks(child.marks) } : {}),
            }
          : {
              type: "hardBreak",
              ...(child.marks ? { marks: cloneMarks(child.marks) } : {}),
            }
      ),
    })),
  };
}

export function applyTextReplacementSuggestion(
  input: ApplyTextReplacementInput
): ApplyTextReplacementResult {
  const kind: SuggestionKind =
    input.start === input.end
      ? "insert"
      : input.replacementText.length === 0
        ? "delete"
        : "replace";

  const trimmedSid = input.sid.trim();
  if (
    !trimmedSid ||
    !Number.isInteger(input.start) ||
    !Number.isInteger(input.end) ||
    input.start < 0 ||
    input.end < input.start ||
    (input.start === input.end && input.replacementText.length === 0)
  ) {
    return { docJson: input.docJson, applied: false, kind };
  }

  const rawStripped = stripInserted(input.docJson);
  const { normalized, indexMap } = buildNormalizedIndexMap(rawStripped);
  if (input.end > normalized.length) {
    return { docJson: input.docJson, applied: false, kind };
  }

  let rawStart: number;
  let rawEnd: number;
  if (rawStripped === normalized) {
    rawStart = input.start;
    rawEnd = input.end;
  } else if (input.start === input.end) {
    rawStart =
      input.start < indexMap.length
        ? indexMap[input.start]
        : indexMap.length > 0
          ? indexMap[indexMap.length - 1] + 1
          : 0;
    rawEnd = rawStart;
  } else {
    rawStart = indexMap[input.start];
    rawEnd = indexMap[input.end - 1] + 1;
  }

  const cloned = cloneDoc(input.docJson);
  const paragraphs = cloned.content ?? [];

  let cursor = 0;
  let targetParagraphIdx = -1;
  let targetChildren: SuggestInlineNode[] | null = null;
  let insertionDone = false;

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    if (pIdx > 0) {
      cursor += 2; // "\n\n" separator between paragraphs
    }
    const paragraph = paragraphs[pIdx];
    const children = paragraph.content ?? [];

    const pStart = cursor;
    let pEnd = cursor;
    for (const child of children) {
      if (child.type === "hardBreak") {
        pEnd += 1;
      } else if (child.type === "text" && !hasMark(child, "suggestionInsert")) {
        pEnd += child.text.length;
      }
    }

    if (rawStart >= pStart && rawEnd <= pEnd) {
      targetParagraphIdx = pIdx;
      // Walk children inside this paragraph to verify clean unmarked span and build replacement
      let nodeCursor = pStart;
      const nextChildren: SuggestInlineNode[] = [];
      let conflict = false;
      let startedSpan = false;
      let finishedSpan = rawStart === rawEnd;

      if (rawStart === rawEnd && children.length === 0 && pStart === rawStart) {
        nextChildren.push({
          type: "text",
          text: input.replacementText,
          marks: [{ type: "suggestionInsert", attrs: { sid: trimmedSid } }],
        });
        insertionDone = true;
      }

      for (const child of children) {
        if (child.type === "hardBreak") {
          const hbStart = nodeCursor;
          const hbEnd = nodeCursor + 1;
          nodeCursor = hbEnd;

          if (rawStart < hbEnd && rawEnd > hbStart) {
            conflict = true;
            break;
          }
          if (startedSpan && !finishedSpan) {
            conflict = true;
            break;
          }
          nextChildren.push(child);
          continue;
        }

        // text node
        if (hasMark(child, "suggestionInsert")) {
          if (startedSpan && !finishedSpan) {
            conflict = true;
            break;
          }
          nextChildren.push(child);
          continue;
        }

        const nStart = nodeCursor;
        const nEnd = nodeCursor + child.text.length;
        nodeCursor = nEnd;

        if (rawStart === rawEnd) {
          if (!insertionDone && rawStart >= nStart && rawStart <= nEnd) {
            if (hasMark(child, "suggestionDelete") && rawStart > nStart && rawStart < nEnd) {
              conflict = true;
              break;
            }
            const offset = rawStart - nStart;
            const before = child.text.slice(0, offset);
            const after = child.text.slice(offset);
            if (before) {
              nextChildren.push({ ...child, text: before });
            }
            nextChildren.push({
              type: "text",
              text: input.replacementText,
              marks: [{ type: "suggestionInsert", attrs: { sid: trimmedSid } }],
            });
            if (after) {
              nextChildren.push({ ...child, text: after });
            }
            insertionDone = true;
          } else {
            nextChildren.push(child);
          }
          continue;
        }

        // Replacement / Deletion span (rawStart < rawEnd)
        if (nEnd <= rawStart || nStart >= rawEnd) {
          nextChildren.push(child);
          continue;
        }

        // Overlaps [rawStart, rawEnd)
        if (hasMark(child, "suggestionDelete")) {
          conflict = true;
          break;
        }

        startedSpan = true;
        const localStart = Math.max(0, rawStart - nStart);
        const localEnd = Math.min(child.text.length, rawEnd - nStart);
        const prefix = child.text.slice(0, localStart);
        const target = child.text.slice(localStart, localEnd);
        const suffix = child.text.slice(localEnd);

        if (prefix) {
          nextChildren.push({ type: "text", text: prefix });
        }
        if (target) {
          nextChildren.push({
            type: "text",
            text: target,
            marks: [{ type: "suggestionDelete", attrs: { sid: trimmedSid } }],
          });
        }

        if (nEnd >= rawEnd) {
          if (input.replacementText.length > 0) {
            nextChildren.push({
              type: "text",
              text: input.replacementText,
              marks: [{ type: "suggestionInsert", attrs: { sid: trimmedSid } }],
            });
          }
          finishedSpan = true;
        }

        if (suffix) {
          nextChildren.push({ type: "text", text: suffix });
        }
      }

      if (!conflict && (rawStart === rawEnd ? insertionDone : startedSpan && finishedSpan)) {
        targetChildren = nextChildren;
      }
      break;
    }

    cursor = pEnd;
  }

  if (targetParagraphIdx === -1 || targetChildren === null) {
    return { docJson: input.docJson, applied: false, kind };
  }

  paragraphs[targetParagraphIdx] = {
    ...paragraphs[targetParagraphIdx],
    content: targetChildren,
  };

  return {
    docJson: { type: "doc", content: paragraphs },
    applied: true,
    kind,
  };
}
