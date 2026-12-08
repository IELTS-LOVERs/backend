import { z } from "zod";
import { RichDocSchema } from "../rich-text/rich-doc.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const objectIdSchema = z
  .string()
  .trim()
  .regex(OBJECT_ID_REGEX, "ID không hợp lệ");

export const DiscussionIdParamSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
});

const lockedPreviewSchema = z
  .union([z.boolean(), z.enum(["1", "true", "0", "false"])])
  .transform((val) => val === true || val === "1" || val === "true")
  .optional();

export const ListDiscussionsSchema = z.object({
  query: z
    .object({
      examId: objectIdSchema.optional(),
      courseLessonId: objectIdSchema.optional(),
      sort: z.enum(["top", "new"]).default("top"),
      cursor: z.string().trim().max(120).optional(),
      limit: z.coerce.number().int().min(1).max(30).default(20),
      lockedPreview: lockedPreviewSchema,
    })
    .refine((val) => Boolean(val.examId) !== Boolean(val.courseLessonId), {
      message: "Phải truyền đúng một trong examId hoặc courseLessonId.",
    }),
});

export const ListDiscussionsByCourseLessonParamSchema = z.object({
  params: z.object({
    slug: z.string().trim().toLowerCase().min(2).max(120),
    lessonId: objectIdSchema,
  }),
  query: z.object({
    sort: z.enum(["top", "new"]).default("top"),
    cursor: z.string().trim().max(120).optional(),
    limit: z.coerce.number().int().min(1).max(30).default(20),
    lockedPreview: lockedPreviewSchema,
  }),
});

export const ListDiscussionsByExamParamSchema = z.object({
  params: z.object({
    examId: objectIdSchema,
  }),
  query: z.object({
    sort: z.enum(["top", "new"]).default("top"),
    cursor: z.string().trim().max(120).optional(),
    limit: z.coerce.number().int().min(1).max(30).default(20),
    lockedPreview: lockedPreviewSchema,
  }),
});

export const ListUnansweredDiscussionsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
});

export const GetRepliesSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  query: z.object({
    cursor: z.string().trim().max(120).optional(),
    limit: z.coerce.number().int().min(1).max(30).default(20),
  }),
});

export const CreateDiscussionSchema = z.object({
  body: z
    .object({
      examId: objectIdSchema.optional(),
      courseLessonId: objectIdSchema.optional(),
      body: z
        .string()
        .trim()
        .min(1, "Nội dung bình luận không được để trống")
        .max(2000, "Nội dung bình luận tối đa 2000 ký tự"),
      bodyDoc: RichDocSchema.optional().nullable(),
      rootId: objectIdSchema.optional().nullable(),
      replyToUserId: objectIdSchema.optional().nullable(),
      questionNumber: z.coerce.number().int().min(1).max(200).optional().nullable(),
      isSpoiler: z.boolean().optional().default(false),
    })
    .refine((val) => Boolean(val.examId) !== Boolean(val.courseLessonId), {
      message: "Phải truyền đúng một trong examId hoặc courseLessonId.",
    }),
});

export const CreateDiscussionByCourseLessonParamSchema = z.object({
  params: z.object({
    slug: z.string().trim().toLowerCase().min(2).max(120),
    lessonId: objectIdSchema,
  }),
  body: z.object({
    body: z
      .string()
      .trim()
      .min(1, "Nội dung bình luận không được để trống")
      .max(2000, "Nội dung bình luận tối đa 2000 ký tự"),
    bodyDoc: RichDocSchema.optional().nullable(),
    rootId: objectIdSchema.optional().nullable(),
    replyToUserId: objectIdSchema.optional().nullable(),
    questionNumber: z.coerce.number().int().min(1).max(200).optional().nullable(),
    isSpoiler: z.boolean().optional().default(false),
  }),
});

export const CreateDiscussionByExamParamSchema = z.object({
  params: z.object({
    examId: objectIdSchema,
  }),
  body: z.object({
    body: z
      .string()
      .trim()
      .min(1, "Nội dung bình luận không được để trống")
      .max(2000, "Nội dung bình luận tối đa 2000 ký tự"),
    bodyDoc: RichDocSchema.optional().nullable(),
    rootId: objectIdSchema.optional().nullable(),
    replyToUserId: objectIdSchema.optional().nullable(),
    questionNumber: z.coerce.number().int().min(1).max(200).optional().nullable(),
    isSpoiler: z.boolean().optional().default(false),
  }),
});

export const UpdateDiscussionSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    body: z
      .string()
      .trim()
      .min(1, "Nội dung bình luận không được để trống")
      .max(2000, "Nội dung bình luận tối đa 2000 ký tự"),
    bodyDoc: RichDocSchema.optional().nullable(),
    questionNumber: z.coerce.number().int().min(1).max(200).optional().nullable(),
    isSpoiler: z.boolean().optional(),
  }),
});

export const HideDiscussionSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    reason: z
      .string()
      .trim()
      .min(1, "Vui lòng nhập lý do ẩn bình luận")
      .max(300, "Lý do tối đa 300 ký tự"),
  }),
});

export type ListDiscussionsQuery = z.infer<typeof ListDiscussionsSchema>["query"];
export type ListUnansweredQuery = z.infer<typeof ListUnansweredDiscussionsSchema>["query"];
export type GetRepliesQuery = z.infer<typeof GetRepliesSchema>["query"];
export type CreateDiscussionBody = z.infer<typeof CreateDiscussionSchema>["body"];
export type UpdateDiscussionBody = z.infer<typeof UpdateDiscussionSchema>["body"];
export type HideDiscussionBody = z.infer<typeof HideDiscussionSchema>["body"];
