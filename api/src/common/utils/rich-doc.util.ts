import type { RichDocValue } from "../../modules/exams/exam.model.js";

interface RichNodeLike {
  type?: unknown;
  text?: unknown;
  content?: unknown;
}

function extractInlineText(node: RichNodeLike): string {
  if (node.type === "text" && typeof node.text === "string") return node.text;
  if (node.type === "hardBreak") return "\n";
  if (node.type === "image") return "";
  if (!Array.isArray(node.content)) return "";
  return node.content.map((child) => extractInlineText(child as RichNodeLike)).join("");
}

function extractBlocks(node: RichNodeLike): string[] {
  const children = Array.isArray(node.content) ? (node.content as RichNodeLike[]) : [];
  switch (node.type) {
    case "doc":
      return children.flatMap(extractBlocks);
    case "paragraph":
    case "heading":
    case "codeBlock":
      return [extractInlineText(node)];
    case "bulletList":
      return children.flatMap((item) => extractBlocks(item).map((line) => `- ${line}`));
    case "orderedList":
      return children.flatMap((item, index) =>
        extractBlocks(item).map((line) => `${index + 1}. ${line}`)
      );
    case "listItem":
    case "blockquote":
      return children.flatMap(extractBlocks);
    case "horizontalRule":
      return [];
    default:
      return children.length > 0 ? children.flatMap(extractBlocks) : [extractInlineText(node)];
  }
}

export function extractRichDocPlainText(doc: RichDocValue | null | undefined): string {
  if (!doc || typeof doc !== "object") return "";
  return extractBlocks(doc as RichNodeLike)
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function isWritingGroupType(groupType: string | undefined): boolean {
  return groupType === "writing_task_1" || groupType === "writing_task_2";
}

function normalizeComparableText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Drops stale `promptDoc` on non-writing questions when plain-text `prompt`
 * was edited independently (e.g. via the plain `<Input>` in the exam builder).
 */
export function resolveSyncedPromptDoc(
  prompt: string | null | undefined,
  promptDoc: RichDocValue | null | undefined,
  groupType: string | undefined
): RichDocValue | undefined {
  if (!promptDoc) return undefined;
  if (isWritingGroupType(groupType)) return promptDoc;

  const normalizedPrompt = normalizeComparableText(prompt ?? "");
  if (!normalizedPrompt) return promptDoc;

  const normalizedDoc = normalizeComparableText(extractRichDocPlainText(promptDoc));
  if (normalizedDoc !== normalizedPrompt) {
    return undefined;
  }

  return promptDoc;
}
