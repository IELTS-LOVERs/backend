import { z } from "zod";

export const AUDIO_MIME_TYPES = [
  "audio/mpeg",
  "audio/wav",
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
] as const;

export const IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export const DOCUMENT_MIME_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 100 * 1024 * 1024;

const AUDIO_MIME_SET = new Set<string>(AUDIO_MIME_TYPES);
const IMAGE_MIME_SET = new Set<string>(IMAGE_MIME_TYPES);
const DOCUMENT_MIME_SET = new Set<string>(DOCUMENT_MIME_TYPES);

export const PresignUploadSchema = z.object({
  body: z
    .object({
      filename: z.string().min(1, "Thiếu tên file"),
      mimeType: z.enum([
        ...AUDIO_MIME_TYPES,
        ...IMAGE_MIME_TYPES,
        ...DOCUMENT_MIME_TYPES,
      ]),
      type: z.enum(["audio", "image", "document"]),
      size: z.number().positive().max(MAX_AUDIO_BYTES),
    })
    .superRefine((data, ctx) => {
      const mimeMatchesType =
        (data.type === "audio" && AUDIO_MIME_SET.has(data.mimeType)) ||
        (data.type === "image" && IMAGE_MIME_SET.has(data.mimeType)) ||
        (data.type === "document" && DOCUMENT_MIME_SET.has(data.mimeType));

      if (!mimeMatchesType) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "mimeType không khớp với loại media đã chọn.",
          path: ["mimeType"],
        });
      }

      if (data.type === "image" && data.size > MAX_IMAGE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Hình ảnh tối đa 10MB.",
          path: ["size"],
        });
      } else if (data.type === "document" && data.size > MAX_DOCUMENT_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Tài liệu tối đa 20MB.",
          path: ["size"],
        });
      }
    }),
});

export type PresignUploadBody = z.infer<typeof PresignUploadSchema>["body"];

export const MediaIdParamSchema = z.object({
  params: z.object({
    id: z.string().regex(/^[0-9a-fA-F]{24}$/, "Media ID không hợp lệ"),
  }),
});

export const PresignAvatarUploadSchema = z.object({
  body: z.object({
    filename: z.string().min(1, "Thiếu tên file"),
    mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
    size: z.number().positive().max(2 * 1024 * 1024, "Ảnh đại diện tối đa 2MB"),
  }),
});

export type PresignAvatarUploadBody = z.infer<typeof PresignAvatarUploadSchema>["body"];

export const ListMediaSchema = z.object({
  query: z.object({
    type: z.enum(["audio", "image", "document"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
});

export type ListMediaQuery = z.infer<typeof ListMediaSchema>["query"];
