import { z } from "zod";

export const PresignUploadSchema = z.object({
  body: z.object({
    filename: z.string().min(1, "Thiếu tên file"),
    mimeType: z.enum(["audio/mpeg", "audio/wav", "image/png", "image/jpeg"]),
    type: z.enum(["audio", "image"]),
    size: z.number().positive().max(100 * 1024 * 1024),
  }),
});

export type PresignUploadBody = z.infer<typeof PresignUploadSchema>["body"];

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
    type: z.enum(["audio", "image"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
});

export type ListMediaQuery = z.infer<typeof ListMediaSchema>["query"];
