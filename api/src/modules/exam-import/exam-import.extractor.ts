import mammoth from "mammoth";
import { extractText } from "unpdf";
import { z } from "zod";
import { BadRequestError } from "../../common/errors/AppError.js";
import { visionJson } from "../ai-gateway/ai-json.js";
import type {
  OpenRouterClient,
  OpenRouterContentPart,
} from "../ai-gateway/openrouter.client.js";
import type { ExamImportSourceType, IExamImportWarning } from "./exam-import-job.model.js";

export const MIN_PDF_PAGE_TEXT_CHARS = 80;
export const MAX_VISION_PAGES = 20;
export const MAX_RAW_TEXT_CHARS = 30_000;
export const MAX_IMAGE_FILES = 10;

const ZIP_LOCAL_FILE_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const PDF_UNREADABLE_MSG = "Không đọc được file. Hãy bỏ mật khẩu hoặc xuất lại PDF.";

const VisionOcrOutputSchema = z.object({
  pages: z
    .array(
      z.object({
        page: z.number().int().min(1),
        markdown: z.string(),
      })
    )
    .default([]),
  text: z.string().optional(),
});

export interface ExtractedDocumentResult {
  sourceType: ExamImportSourceType;
  rawText: string;
  html?: string;
  textChars: number;
  pageCount: number;
  pagesNeedingVision: number[];
  visionPageCount: number;
  warnings: IExamImportWarning[];
}

export interface ExtractorDeps {
  visionClient?: OpenRouterClient;
  userId?: string;
  jobId?: string;
  originalName?: string;
}

/**
 * Validates that a buffer is a PKZIP archive containing a `word/document.xml`
 * entry in its central directory (or local headers as fallback).
 */
export function hasDocxDocumentXml(buffer: Buffer): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    return false;
  }

  // Must start with ZIP local file header magic PK\x03\x04
  if (buffer.readUInt32LE(0) !== ZIP_LOCAL_FILE_SIG) {
    return false;
  }

  // Find End of Central Directory (EOCD) scanning backwards (max comment = 65535)
  const minOffset = Math.max(0, buffer.length - (22 + 65535));
  let eocdOffset = -1;
  for (let pos = buffer.length - 22; pos >= minOffset; pos -= 1) {
    if (buffer.readUInt32LE(pos) === ZIP_EOCD_SIG) {
      eocdOffset = pos;
      break;
    }
  }

  if (eocdOffset >= 0 && eocdOffset + 20 <= buffer.length) {
    const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
    const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
    const cdSize = buffer.readUInt32LE(eocdOffset + 12);

    if (cdOffset < buffer.length && cdOffset + cdSize <= eocdOffset) {
      let cursor = cdOffset;
      for (let i = 0; i < totalEntries && cursor + 46 <= buffer.length; i += 1) {
        if (buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_SIG) {
          break;
        }
        const fileNameLen = buffer.readUInt16LE(cursor + 28);
        const extraLen = buffer.readUInt16LE(cursor + 30);
        const commentLen = buffer.readUInt16LE(cursor + 32);
        const nameStart = cursor + 46;
        const nameEnd = nameStart + fileNameLen;
        if (nameEnd > buffer.length) break;

        const entryName = buffer.subarray(nameStart, nameEnd).toString("utf8").replace(/\\/g, "/");
        if (entryName === "word/document.xml") {
          return true;
        }
        cursor = nameEnd + extraLen + commentLen;
      }
      return false;
    }
  }

  // Fallback: scan local file headers if EOCD was truncated
  let pos = 0;
  while (pos + 30 <= buffer.length && buffer.readUInt32LE(pos) === ZIP_LOCAL_FILE_SIG) {
    const compSize = buffer.readUInt32LE(pos + 18);
    const fileNameLen = buffer.readUInt16LE(pos + 26);
    const extraLen = buffer.readUInt16LE(pos + 28);
    const nameStart = pos + 30;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > buffer.length) break;

    const entryName = buffer.subarray(nameStart, nameEnd).toString("utf8").replace(/\\/g, "/");
    if (entryName === "word/document.xml") {
      return true;
    }
    const nextPos = nameEnd + extraLen + compSize;
    if (nextPos <= pos) break;
    pos = nextPos;
  }

  return false;
}

export async function extractDocx(buffer: Buffer): Promise<ExtractedDocumentResult> {
  if (!hasDocxDocumentXml(buffer)) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Tệp DOCX không hợp lệ hoặc bị hỏng (thiếu word/document.xml)."
    );
  }

  let html: string;
  let rawText: string;
  try {
    const [htmlResult, textResult] = await Promise.all([
      mammoth.convertToHtml({ buffer }),
      mammoth.extractRawText({ buffer }),
    ]);
    html = (htmlResult.value ?? "").trim();
    rawText = (textResult.value ?? "").trim();
  } catch {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Không thể đọc nội dung tệp DOCX. Vui lòng kiểm tra lại định dạng file."
    );
  }

  if (!rawText) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Tệp DOCX không chứa nội dung văn bản để trích xuất."
    );
  }

  return {
    sourceType: "docx",
    rawText,
    html,
    textChars: rawText.length,
    pageCount: 1,
    pagesNeedingVision: [],
    visionPageCount: 0,
    warnings: [],
  };
}

export async function extractPdf(
  buffer: Buffer,
  deps?: ExtractorDeps
): Promise<ExtractedDocumentResult> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5 || buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new BadRequestError("IMPORT_PARSE_FAILED", PDF_UNREADABLE_MSG);
  }

  let pageTexts: string[];
  let totalPages: number;

  try {
    const extracted = await extractText(new Uint8Array(buffer), { mergePages: false });
    totalPages = extracted.totalPages;
    pageTexts = Array.isArray(extracted.text) ? extracted.text.map((t) => String(t ?? "")) : [];
  } catch {
    throw new BadRequestError("IMPORT_PARSE_FAILED", PDF_UNREADABLE_MSG);
  }

  if (totalPages === 0 || pageTexts.length === 0) {
    throw new BadRequestError("IMPORT_PARSE_FAILED", PDF_UNREADABLE_MSG);
  }

  const pagesNeedingVision: number[] = [];
  for (let i = 0; i < pageTexts.length; i += 1) {
    if (pageTexts[i].trim().length < MIN_PDF_PAGE_TEXT_CHARS) {
      pagesNeedingVision.push(i + 1);
    }
  }

  const warnings: IExamImportWarning[] = [];
  let visionPageCount = 0;

  if (pagesNeedingVision.length > 0) {
    const pagesToProcess = pagesNeedingVision.slice(0, MAX_VISION_PAGES);
    visionPageCount = pagesToProcess.length;

    if (pagesNeedingVision.length > MAX_VISION_PAGES) {
      warnings.push({
        path: "source",
        code: "unsupported_block",
        message: "Tài liệu vượt quá 20 trang ảnh scan — chỉ trích xuất 20 trang đầu",
      });
    }

    const fileDataUrl = `data:application/pdf;base64,${buffer.toString("base64")}`;
    const contentParts: OpenRouterContentPart[] = [
      {
        type: "text",
        text: [
          `Hãy đọc chính xác toàn bộ nội dung văn bản, câu hỏi, bảng biểu (dạng Markdown table), đáp án và giải thích ở các trang PDF sau: ${pagesToProcess.join(", ")}.`,
          "Trả về JSON hợp lệ theo định dạng: { \"pages\": [{ \"page\": <số trang 1-based>, \"markdown\": \"<nội dung trang>\" }] }.",
          "Giữ nguyên số câu hỏi, lựa chọn A/B/C/D, bảng biểu và phần Answer Key nếu có.",
        ].join("\n"),
      },
      {
        type: "file",
        file: {
          filename: deps?.originalName || "document.pdf",
          file_data: fileDataUrl,
        },
      },
    ];

    const visionRes = await visionJson({
      client: deps?.visionClient,
      feature: "exam_import",
      promptKey: "import.vision.ocr.v1",
      promptVersion: 1,
      system:
        "Bạn là công cụ OCR tài liệu đề thi IELTS chính xác cao. Trả lời DUY NHẤT bằng JSON hợp lệ gồm mảng pages [{ page, markdown }].",
      user: contentParts,
      schema: VisionOcrOutputSchema,
      maxTokens: 6000,
      userId: deps?.userId,
      jobId: deps?.jobId,
    });

    const ocrByPage = new Map<number, string>();
    for (const entry of visionRes.data.pages) {
      if (entry.markdown.trim()) {
        ocrByPage.set(entry.page, entry.markdown.trim());
      }
    }

    for (const pageNum of pagesToProcess) {
      const ocrText = ocrByPage.get(pageNum);
      if (ocrText) {
        pageTexts[pageNum - 1] = ocrText;
      } else if (visionRes.data.text?.trim() && pagesToProcess.length === 1) {
        pageTexts[pageNum - 1] = visionRes.data.text.trim();
      }
    }
  }

  const combinedText = pageTexts
    .map((t) => t.trim())
    .filter(Boolean)
    .join("\n\n");

  if (!combinedText) {
    throw new BadRequestError("IMPORT_PARSE_FAILED", PDF_UNREADABLE_MSG);
  }

  return {
    sourceType: "pdf",
    rawText: combinedText,
    textChars: combinedText.length,
    pageCount: totalPages,
    pagesNeedingVision,
    visionPageCount,
    warnings,
  };
}

export function extractTextSource(rawText: string): ExtractedDocumentResult {
  const trimmed = (rawText ?? "").trim();
  if (!trimmed) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Nội dung văn bản không được để trống."
    );
  }

  if (trimmed.length > MAX_RAW_TEXT_CHARS) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      `Nội dung văn bản vượt quá giới hạn tối đa ${MAX_RAW_TEXT_CHARS.toLocaleString("vi-VN")} ký tự.`
    );
  }

  return {
    sourceType: "text",
    rawText: trimmed,
    textChars: trimmed.length,
    pageCount: 1,
    pagesNeedingVision: [],
    visionPageCount: 0,
    warnings: [],
  };
}

export async function extractImagesSource(
  images: Array<{ buffer: Buffer; mimeType: string; filename?: string }>,
  deps?: ExtractorDeps
): Promise<ExtractedDocumentResult> {
  if (!Array.isArray(images) || images.length === 0) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Cần ít nhất 1 hình ảnh để trích xuất đề thi."
    );
  }

  if (images.length > MAX_IMAGE_FILES) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      `Chỉ hỗ trợ tối đa ${MAX_IMAGE_FILES} hình ảnh mỗi lần nhập đề.`
    );
  }

  const contentParts: OpenRouterContentPart[] = [
    {
      type: "text",
      text: [
        `Hãy đọc chính xác toàn bộ nội dung văn bản, câu hỏi, bảng biểu (Markdown), đáp án và giải thích từ ${images.length} ảnh đề thi IELTS theo đúng thứ tự.`,
        'Trả về JSON hợp lệ: { "pages": [{ "page": 1, "markdown": "..." }] }.',
      ].join("\n"),
    },
    ...images.map((img) => ({
      type: "image_url" as const,
      image_url: {
        url: `data:${img.mimeType};base64,${img.buffer.toString("base64")}`,
      },
    })),
  ];

  const visionRes = await visionJson({
    client: deps?.visionClient,
    feature: "exam_import",
    promptKey: "import.vision.ocr.v1",
    promptVersion: 1,
    system:
      "Bạn là công cụ OCR tài liệu đề thi IELTS chính xác cao. Trả lời DUY NHẤT bằng JSON hợp lệ gồm mảng pages [{ page, markdown }].",
    user: contentParts,
    schema: VisionOcrOutputSchema,
    maxTokens: 6000,
    userId: deps?.userId,
    jobId: deps?.jobId,
  });

  const combinedText =
    visionRes.data.pages
      .slice()
      .sort((a, b) => a.page - b.page)
      .map((p) => p.markdown.trim())
      .filter(Boolean)
      .join("\n\n") ||
    visionRes.data.text?.trim() ||
    "";

  if (!combinedText) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Không trích xuất được nội dung văn bản từ hình ảnh."
    );
  }

  return {
    sourceType: "images",
    rawText: combinedText,
    textChars: combinedText.length,
    pageCount: images.length,
    pagesNeedingVision: images.map((_, idx) => idx + 1),
    visionPageCount: images.length,
    warnings: [],
  };
}
