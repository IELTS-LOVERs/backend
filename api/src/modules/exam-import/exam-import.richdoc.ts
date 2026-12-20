import type { RichDocValue } from "../exams/exam.model.js";
import {
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  RichDocSchema,
  type RichMarkInput,
  type RichNodeInput,
} from "../rich-text/rich-doc.validation.js";

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function makeTextNode(text: string, marks?: RichMarkInput[]): RichNodeInput | null {
  if (!text) return null;
  return marks && marks.length > 0
    ? { type: "text", text, marks: marks.map((m) => ({ ...m })) }
    : { type: "text", text };
}

function makeParagraphNode(content?: RichNodeInput[]): RichNodeInput {
  const validContent = (content ?? []).filter((n) => n.type !== "text" || Boolean(n.text));
  return validContent.length > 0
    ? { type: "paragraph", content: validContent }
    : { type: "paragraph" };
}

export const MAX_RICHDOC_BLOCKS = 1_500;
export const MAX_RICHDOC_LIST_ITEMS = 1_000;

export function plainTextToRichDoc(text: string): RichDocValue {
  const normalized = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { type: "doc", content: [{ type: "paragraph" }] };
  }

  const lines = normalized.split("\n");
  const blocks: RichNodeInput[] = [];
  let currentBullets: RichNodeInput[] = [];
  let currentOrdered: RichNodeInput[] = [];

  const flushBullets = () => {
    if (currentBullets.length > 0) {
      if (blocks.length < MAX_RICHDOC_BLOCKS) {
        blocks.push({ type: "bulletList", content: currentBullets });
      }
      currentBullets = [];
    }
  };

  const flushOrdered = () => {
    if (currentOrdered.length > 0) {
      if (blocks.length < MAX_RICHDOC_BLOCKS) {
        blocks.push({ type: "orderedList", content: currentOrdered });
      }
      currentOrdered = [];
    }
  };

  for (const rawLine of lines) {
    if (blocks.length >= MAX_RICHDOC_BLOCKS) break;
    const line = rawLine.trim();
    if (!line) {
      flushBullets();
      flushOrdered();
      continue;
    }

    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch && currentBullets.length < MAX_RICHDOC_LIST_ITEMS) {
      flushOrdered();
      const t = makeTextNode(bulletMatch[1].trim());
      currentBullets.push({
        type: "listItem",
        content: [makeParagraphNode(t ? [t] : [])],
      });
      continue;
    }

    const orderedMatch = line.match(/^\d+[.)]\s+(.+)$/);
    if (
      orderedMatch &&
      currentOrdered.length > 0 &&
      currentOrdered.length < MAX_RICHDOC_LIST_ITEMS
    ) {
      flushBullets();
      const t = makeTextNode(orderedMatch[1].trim());
      currentOrdered.push({
        type: "listItem",
        content: [makeParagraphNode(t ? [t] : [])],
      });
      continue;
    }

    flushBullets();
    flushOrdered();
    if (blocks.length >= MAX_RICHDOC_BLOCKS) break;
    const t = makeTextNode(line);
    blocks.push(makeParagraphNode(t ? [t] : []));
  }

  flushBullets();
  flushOrdered();

  return {
    type: "doc",
    content: blocks.length > 0 ? blocks : [{ type: "paragraph" }],
  };
}

function parseInlineHtml(htmlSnippet: string): { nodes: RichNodeInput[]; plainText: string } {
  const tokenRe = /<\/?(strong|b|em|i|u|s|del|code|br)\b[^>]*>|<[^>]+>|[^<]+/gi;
  const markStack: string[] = [];
  const nodes: RichNodeInput[] = [];
  const textParts: string[] = [];

  const toMarks = (): RichMarkInput[] => {
    const seen = new Set<string>();
    const marks: RichMarkInput[] = [];
    for (const tag of markStack) {
      let type: string | null = null;
      if (tag === "strong" || tag === "b") type = "bold";
      else if (tag === "em" || tag === "i") type = "italic";
      else if (tag === "u") type = "underline";
      else if (tag === "s" || tag === "del") type = "strike";
      else if (tag === "code") type = "code";
      if (type && !seen.has(type)) {
        seen.add(type);
        marks.push({ type });
      }
    }
    return marks;
  };

  for (const match of htmlSnippet.matchAll(tokenRe)) {
    const token = match[0];
    if (!token.startsWith("<")) {
      const decoded = decodeHtmlEntities(token).replace(/\s+/g, " ");
      if (decoded) {
        const node = makeTextNode(decoded, toMarks());
        if (node) nodes.push(node);
        textParts.push(decoded);
      }
      continue;
    }

    const tagMatch = token.match(/^<\s*(\/)?\s*([a-zA-Z0-9]+)/);
    if (!tagMatch) continue;
    const isClose = Boolean(tagMatch[1]);
    const tag = tagMatch[2].toLowerCase();

    if (tag === "br") {
      nodes.push({ type: "hardBreak" });
      textParts.push("\n");
      continue;
    }

    if (["strong", "b", "em", "i", "u", "s", "del", "code"].includes(tag)) {
      if (isClose) {
        const idx = markStack.lastIndexOf(tag);
        if (idx >= 0) markStack.splice(idx, 1);
      } else {
        markStack.push(tag);
      }
    }
  }

  // Trim leading/trailing whitespace on inline sequence
  while (nodes.length > 0 && nodes[0].type === "text" && nodes[0].text?.trim() === "") {
    nodes.shift();
  }
  while (
    nodes.length > 0 &&
    nodes[nodes.length - 1].type === "text" &&
    nodes[nodes.length - 1].text?.trim() === ""
  ) {
    nodes.pop();
  }

  return {
    nodes,
    plainText: textParts.join("").replace(/[ \t]+/g, " ").trim(),
  };
}

function parseTableHtml(tableInnerHtml: string): {
  node: RichNodeInput;
  plainText: string;
  truncated: boolean;
} {
  let truncated = false;
  const rowMatches = [...tableInnerHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const rows: RichNodeInput[] = [];
  const rowTexts: string[] = [];

  if (rowMatches.length > MAX_TABLE_ROWS) {
    truncated = true;
  }

  for (const rowMatch of rowMatches.slice(0, MAX_TABLE_ROWS)) {
    const rowHtml = rowMatch[1];
    const cellMatches = [...rowHtml.matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi)];
    const cells: RichNodeInput[] = [];
    const cellTexts: string[] = [];
    let colCount = 0;

    for (const cellMatch of cellMatches) {
      const tag = cellMatch[1].toLowerCase() === "th" ? "tableHeader" : "tableCell";
      const attrsStr = cellMatch[2] ?? "";
      const cellBody = cellMatch[3] ?? "";

      const colspanMatch = attrsStr.match(/\bcolspan\s*=\s*["']?(\d+)/i);
      const rowspanMatch = attrsStr.match(/\browspan\s*=\s*["']?(\d+)/i);
      let colspan = colspanMatch ? Number.parseInt(colspanMatch[1], 10) : 1;
      const rowspan = rowspanMatch ? Number.parseInt(rowspanMatch[1], 10) : 1;
      if (!Number.isInteger(colspan) || colspan < 1) colspan = 1;

      if (colCount >= MAX_TABLE_COLS || cells.length >= MAX_TABLE_COLS) {
        truncated = true;
        break;
      }

      if (colCount + colspan > MAX_TABLE_COLS) {
        colspan = MAX_TABLE_COLS - colCount;
        truncated = true;
      }
      colCount += colspan;

      const parsedInline = parseInlineHtml(cellBody.replace(/<\/p>\s*<p[^>]*>/gi, "<br>"));
      const cellParagraph = makeParagraphNode(parsedInline.nodes);
      const attrs: Record<string, unknown> = {};
      if (colspan > 1) attrs.colspan = colspan;
      if (Number.isInteger(rowspan) && rowspan > 1) attrs.rowspan = Math.min(rowspan, MAX_TABLE_ROWS);

      cells.push({
        type: tag,
        ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
        content: [cellParagraph],
      });
      cellTexts.push(parsedInline.plainText);
    }

    if (cells.length > 0) {
      rows.push({ type: "tableRow", content: cells });
      rowTexts.push(cellTexts.join("\t"));
    }
  }

  return {
    node: {
      type: "table",
      content:
        rows.length > 0
          ? rows
          : [{ type: "tableRow", content: [{ type: "tableCell", content: [makeParagraphNode()] }] }],
    },
    plainText: rowTexts.join("\n"),
    truncated,
  };
}

function parseListHtml(listInnerHtml: string, ordered: boolean): {
  node: RichNodeInput;
  plainText: string;
} {
  const items: RichNodeInput[] = [];
  const itemTexts: string[] = [];
  const liMatches = [...listInnerHtml.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)];

  for (let i = 0; i < liMatches.length; i++) {
    const inner = liMatches[i][1] ?? "";
    const parsed = parseInlineHtml(inner.replace(/<\/p>\s*<p[^>]*>/gi, "<br>"));
    items.push({
      type: "listItem",
      content: [makeParagraphNode(parsed.nodes)],
    });
    if (parsed.plainText) {
      itemTexts.push(ordered ? `${i + 1}. ${parsed.plainText}` : `- ${parsed.plainText}`);
    }
  }

  return {
    node: {
      type: ordered ? "orderedList" : "bulletList",
      content: items.length > 0 ? items : [{ type: "listItem", content: [makeParagraphNode()] }],
    },
    plainText: itemTexts.join("\n"),
  };
}

export function htmlToRichDoc(html: string): {
  doc: RichDocValue;
  plainText: string;
  truncatedTable: boolean;
} {
  const cleaned = (html ?? "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .trim();

  if (!cleaned) {
    return {
      doc: { type: "doc", content: [{ type: "paragraph" }] },
      plainText: "",
      truncatedTable: false,
    };
  }

  const blockRe =
    /<(table|ul|ol|blockquote|h[1-6]|p)\b([^>]*)>([\s\S]*?)<\/\1>|<hr\b[^>]*\/?>/gi;
  const blocks: RichNodeInput[] = [];
  const plainBlocks: string[] = [];
  let truncatedTable = false;
  let lastIndex = 0;

  for (const match of cleaned.matchAll(blockRe)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > lastIndex) {
      const gapText = decodeHtmlEntities(cleaned.slice(lastIndex, matchIndex).replace(/<[^>]+>/g, " ")).trim();
      if (gapText) {
        const t = makeTextNode(gapText);
        blocks.push(makeParagraphNode(t ? [t] : []));
        plainBlocks.push(gapText);
      }
    }
    lastIndex = matchIndex + match[0].length;

    if (/^<hr\b/i.test(match[0])) {
      blocks.push({ type: "horizontalRule" });
      continue;
    }

    const tag = match[1].toLowerCase();
    const inner = match[3] ?? "";

    if (tag === "table") {
      const tbl = parseTableHtml(inner);
      blocks.push(tbl.node);
      if (tbl.plainText) plainBlocks.push(tbl.plainText);
      if (tbl.truncated) truncatedTable = true;
    } else if (tag === "ul" || tag === "ol") {
      const list = parseListHtml(inner, tag === "ol");
      blocks.push(list.node);
      if (list.plainText) plainBlocks.push(list.plainText);
    } else if (tag === "blockquote") {
      const parsed = parseInlineHtml(inner.replace(/<\/p>\s*<p[^>]*>/gi, "<br>"));
      blocks.push({
        type: "blockquote",
        content: [makeParagraphNode(parsed.nodes)],
      });
      if (parsed.plainText) plainBlocks.push(parsed.plainText);
    } else if (/^h([1-6])$/.test(tag)) {
      const rawLevel = Number.parseInt(tag.slice(1), 10);
      const level = Math.min(3, Math.max(1, rawLevel));
      const parsed = parseInlineHtml(inner);
      if (parsed.nodes.length > 0) {
        blocks.push({
          type: "heading",
          attrs: { level },
          content: parsed.nodes,
        });
        if (parsed.plainText) plainBlocks.push(parsed.plainText);
      }
    } else {
      const parsed = parseInlineHtml(inner);
      if (parsed.nodes.length > 0) {
        blocks.push(makeParagraphNode(parsed.nodes));
        if (parsed.plainText) plainBlocks.push(parsed.plainText);
      }
    }
  }

  if (lastIndex < cleaned.length) {
    const tailText = decodeHtmlEntities(cleaned.slice(lastIndex).replace(/<[^>]+>/g, " ")).trim();
    if (tailText) {
      const t = makeTextNode(tailText);
      blocks.push(makeParagraphNode(t ? [t] : []));
      plainBlocks.push(tailText);
    }
  }

  const doc: RichDocValue = {
    type: "doc",
    content: blocks.length > 0 ? blocks : [{ type: "paragraph" }],
  };

  const validated = RichDocSchema.safeParse(doc);
  if (!validated.success) {
    const fallbackText = plainBlocks.join("\n\n");
    let fallbackDoc = plainTextToRichDoc(fallbackText.slice(0, 40_000));
    if (!RichDocSchema.safeParse(fallbackDoc).success) {
      fallbackDoc = plainTextToRichDoc(fallbackText.slice(0, 10_000).replace(/\n+/g, " "));
    }
    return {
      doc: fallbackDoc,
      plainText: fallbackText,
      truncatedTable,
    };
  }

  return {
    doc,
    plainText: plainBlocks.join("\n\n"),
    truncatedTable,
  };
}

const QUESTION_NUMBER_PREFIX_RE =
  /^\s*(?:(?:câu|question|q)\s*\d+\s*[.):-]?\s*|\d+\s*[.):-]\s*)/i;

const LABELED_ANSWER_PREFIX_RE =
  /^(?:answer|đáp\s*án)\s*[:-]\s*(?:not\s+given|true|false|yes|no|[^.\-–:\n]{1,40}?)\s*(?:[-–.:]+\s*|\s+(?=(?:giải\s*thích|explanation|lý\s*do|reason)\b)|$)/i;

const BARE_ANSWER_PREFIX_RE =
  /^(?:not\s+given|true|false|yes|no|[A-Z]{1,2})\b\s*(?:[-–.:]+\s*|\s+(?=(?:giải\s*thích|explanation|lý\s*do|reason)\b))/i;
const SHORT_ANSWER_PREFIX_RE = /^[A-Z]{1,2}\b/;
const TEXT_ANSWER_PREFIX_RE = /^(?:not\s+given|true|false|yes|no)\b/i;

const EXPLANATION_LABEL_PREFIX_RE =
  /^(?:giải\s*thích|explanation|lý\s*do|reason)\s*[:-]?\s*/i;

const STANDALONE_EXPLANATION_LABEL_RE =
  /^\s*(?:giải\s*thích|explanation|đáp\s*án)\s*[:-]\s*/i;

const EXPLANATION_SECTION_LABELS = [
  "Giải thích",
  "Trích dẫn",
  "Dẫn chứng",
  "Từ vựng",
  "Từ khóa",
  "Lưu ý",
  "Explanation",
  "Quote",
  "Evidence",
  "Vocabulary",
  "Keywords",
] as const;

export function stripRedundantExplanationPrefix(raw: string): string {
  let cleaned = (raw ?? "").replace(/\r\n/g, "\n").trim();
  if (!cleaned) return "";

  const hadQuestionPrefix = QUESTION_NUMBER_PREFIX_RE.test(cleaned);
  if (hadQuestionPrefix) {
    cleaned = cleaned.replace(QUESTION_NUMBER_PREFIX_RE, "").trim();
  }

  if (LABELED_ANSWER_PREFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(LABELED_ANSWER_PREFIX_RE, "").trim();
    if (EXPLANATION_LABEL_PREFIX_RE.test(cleaned)) {
      cleaned = cleaned.replace(EXPLANATION_LABEL_PREFIX_RE, "").trim();
    }
    return cleaned;
  }

  if (hadQuestionPrefix &&
      (SHORT_ANSWER_PREFIX_RE.test(cleaned) || TEXT_ANSWER_PREFIX_RE.test(cleaned)) &&
      BARE_ANSWER_PREFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(BARE_ANSWER_PREFIX_RE, "").trim();
    if (EXPLANATION_LABEL_PREFIX_RE.test(cleaned)) {
      cleaned = cleaned.replace(EXPLANATION_LABEL_PREFIX_RE, "").trim();
    }
    return cleaned;
  }

  if (hadQuestionPrefix && EXPLANATION_LABEL_PREFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(EXPLANATION_LABEL_PREFIX_RE, "").trim();
    return cleaned;
  }

  if (STANDALONE_EXPLANATION_LABEL_RE.test(cleaned)) {
    cleaned = cleaned.replace(STANDALONE_EXPLANATION_LABEL_RE, "").trim();
  }

  return cleaned;
}

export function buildExplanationRichDoc(rawExplanation: string): {
  explanation: string;
  explanationDoc: RichDocValue;
} {
  const stripped = stripRedundantExplanationPrefix(rawExplanation);
  if (!stripped) {
    return {
      explanation: "",
      explanationDoc: { type: "doc", content: [{ type: "paragraph" }] },
    };
  }

  const labelPattern = EXPLANATION_SECTION_LABELS.join("|");
  // Split before known section labels even when they appear inline on the same line
  const withBreaks = stripped.replace(
    new RegExp(`(?:^|\\s+)(?=(?:${labelPattern})\\s*:)`, "gi"),
    "\n"
  );

  const segments = withBreaks
    .split("\n")
    .map((line) => line.replace(/^[-*•]\s+/, "").trim())
    .filter(Boolean);

  const items: RichNodeInput[] = [];
  const plainLines: string[] = [];
  const labelRe = new RegExp(`^(${labelPattern})\\s*:\\s*(.*)$`, "i");

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const labelMatch = seg.match(labelRe);

    if (labelMatch) {
      const label = labelMatch[1].trim();
      let body = labelMatch[2].trim();
      if (!body && segments[i + 1] && !labelRe.test(segments[i + 1])) {
        body = segments[++i];
      }
      const labelText = body ? `${label}: ` : `${label}:`;
      items.push({
        type: "listItem",
        content: [
          makeParagraphNode([
            { type: "text", text: labelText, marks: [{ type: "bold" }] },
            ...(body ? [{ type: "text", text: body }] : []),
          ]),
        ],
      });
      plainLines.push(labelText + body);
    } else if (i === 0 && segments.length > 1) {
      // Prefix the first unlabeled rationale segment with "Giải thích: "
      items.push({
        type: "listItem",
        content: [
          makeParagraphNode([
            { type: "text", text: "Giải thích: ", marks: [{ type: "bold" }] },
            { type: "text", text: seg },
          ]),
        ],
      });
      plainLines.push(`Giải thích: ${seg}`);
    } else {
      items.push({
        type: "listItem",
        content: [makeParagraphNode([{ type: "text", text: seg }])],
      });
      plainLines.push(seg);
    }
  }

  const explanationDoc: RichDocValue = {
    type: "doc",
    content: [
      {
        type: "bulletList",
        content: items,
      },
    ],
  };

  return {
    explanation: plainLines.join("\n"),
    explanationDoc,
  };
}
