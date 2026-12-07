import { z } from "zod";
import { CreateExamSchema } from "../exams/exam.validation.js";
import { EXAM_IMPORT_SOURCE_TYPES, EXAM_IMPORT_STATUSES } from "./exam-import-job.model.js";
import { MAX_IMAGE_FILES, MAX_RAW_TEXT_CHARS } from "./exam-import.extractor.js";

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = z.string().regex(OBJECT_ID_RE, "ID không hợp lệ.");

export const ImportHintsSchema = z.object({
  kind: z.enum(["mock", "practice"]).default("practice"),
  skill: z.enum(["listening", "reading", "writing", "speaking"]).optional(),
  title: z.string().trim().min(1, "Tiêu đề gợi ý không được để trống").max(200).optional(),
});

export const CreateExamImportSchema = z.object({
  body: z
    .object({
      mediaId: objectIdSchema.optional(),
      sourceType: z.enum(EXAM_IMPORT_SOURCE_TYPES).optional(),
      mediaIds: z
        .array(objectIdSchema)
        .min(1, "Cần ít nhất 1 hình ảnh.")
        .max(MAX_IMAGE_FILES, `Tối đa ${MAX_IMAGE_FILES} hình ảnh mỗi lần nhập đề.`)
        .optional(),
      rawText: z.string().optional(),
      hints: ImportHintsSchema.default({ kind: "practice" }),
    })
    .superRefine((data, ctx) => {
      if (data.sourceType === "images") {
        if (!data.mediaIds || data.mediaIds.length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["mediaIds"],
            message: "Cần cung cấp danh sách mediaIds cho nguồn hình ảnh.",
          });
        }
        return;
      }

      if (data.sourceType === "text") {
        const trimmed = (data.rawText ?? "").trim();
        if (!trimmed) {
          ctx.addIssue({
            code: "custom",
            path: ["rawText"],
            message: "Nội dung văn bản không được để trống.",
          });
        } else if (trimmed.length > MAX_RAW_TEXT_CHARS) {
          ctx.addIssue({
            code: "custom",
            path: ["rawText"],
            message: `Nội dung văn bản tối đa ${MAX_RAW_TEXT_CHARS.toLocaleString("vi-VN")} ký tự.`,
          });
        }
        return;
      }

      if (data.sourceType === "pdf" || data.sourceType === "docx") {
        if (!data.mediaId) {
          ctx.addIssue({
            code: "custom",
            path: ["mediaId"],
            message: "Thiếu mediaId cho tệp tài liệu.",
          });
        }
        return;
      }

      // sourceType omitted: require one of mediaId, mediaIds, or non-empty rawText
      const hasMediaId = Boolean(data.mediaId);
      const hasMediaIds = Boolean(data.mediaIds && data.mediaIds.length > 0);
      const trimmedText = (data.rawText ?? "").trim();
      const hasRawText = trimmedText.length > 0;

      if (data.rawText !== undefined && !hasRawText && !hasMediaId && !hasMediaIds) {
        ctx.addIssue({
          code: "custom",
          path: ["rawText"],
          message: "Nội dung văn bản không được để trống.",
        });
        return;
      }

      if (hasRawText && trimmedText.length > MAX_RAW_TEXT_CHARS) {
        ctx.addIssue({
          code: "custom",
          path: ["rawText"],
          message: `Nội dung văn bản tối đa ${MAX_RAW_TEXT_CHARS.toLocaleString("vi-VN")} ký tự.`,
        });
        return;
      }

      const providedSources = [hasMediaId, hasMediaIds, hasRawText].filter(Boolean).length;
      if (providedSources === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["mediaId"],
          message: "Cần cung cấp mediaId, mediaIds hoặc rawText.",
        });
      } else if (providedSources > 1) {
        ctx.addIssue({
          code: "custom",
          path: ["sourceType"],
          message: "Chỉ được chọn một loại nguồn dữ liệu cho mỗi lượt nhập đề.",
        });
      }
    }),
});

export const ListExamImportsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    status: z.enum(EXAM_IMPORT_STATUSES).optional(),
  }),
});

export const ExamImportIdParamSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
});

export const PatchExamImportDraftSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    draft: CreateExamSchema.shape.body,
  }),
});

export const CommitExamImportSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      title: z.string().trim().min(3, "Tiêu đề tối thiểu 3 ký tự").max(200).optional(),
    })
    .default({}),
});

export type CreateExamImportBody = z.infer<typeof CreateExamImportSchema>["body"];
export type ListExamImportsQuery = z.infer<typeof ListExamImportsSchema>["query"];
export type ExamImportIdParam = z.infer<typeof ExamImportIdParamSchema>["params"];
export type PatchExamImportDraftBody = z.infer<typeof PatchExamImportDraftSchema>["body"];
export type CommitExamImportBody = z.infer<typeof CommitExamImportSchema>["body"];
