import { z } from "zod";
import { RichDocSchema } from "../rich-text/rich-doc.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const objectIdSchema = z.string().trim().regex(OBJECT_ID_REGEX, "ID không hợp lệ");
const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, "Slug tối thiểu 2 ký tự")
  .max(120, "Slug tối đa 120 ký tự")
  .regex(SLUG_REGEX, "Slug chỉ gồm chữ thường, số và dấu gạch ngang");

const skillEnum = z.enum(["listening", "reading", "writing", "speaking"]);
const accessModelEnum = z.enum(["pro_included", "standalone", "pro_or_standalone"]);
const unlockModeEnum = z.enum(["free_order", "sequential"]);
const courseStatusEnum = z.enum(["draft", "published", "archived"]);
const lessonStatusEnum = z.enum(["draft", "published"]);
const docCategoryEnum = z.enum(["class_material", "homework", "slide"]);

export const CourseSlugParamSchema = z.object({
  params: z.object({
    slug: slugSchema,
  }),
});

export const CourseLessonParamSchema = z.object({
  params: z.object({
    slug: slugSchema,
    lessonId: objectIdSchema,
  }),
});

export const CoursePdfParamSchema = z.object({
  params: z.object({
    slug: slugSchema,
    lessonId: objectIdSchema,
    docId: objectIdSchema,
  }),
});

export const ListPublicCoursesSchema = z.object({
  query: z.object({
    skill: skillEnum.optional(),
    accessModel: accessModelEnum.optional(),
    search: z.string().trim().max(120).optional(),
  }),
});

export const UpdateLessonProgressSchema = z.object({
  params: z.object({
    slug: slugSchema,
    lessonId: objectIdSchema,
  }),
  body: z.object({
    watchedSec: z.coerce.number().min(0).max(86_400).optional(),
    videoCompleted: z.boolean().optional(),
    markCompleted: z.boolean().optional(),
    personalNote: z.string().max(5000, "Ghi chú tối đa 5000 ký tự").optional().nullable(),
  }),
});

export const TeacherCourseIdParamSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
});

export const TeacherChapterParamSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
    chapterId: objectIdSchema,
  }),
});

export const TeacherLessonParamSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
    lessonId: objectIdSchema,
  }),
});

export const TeacherEnrollmentParamSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
    enrollmentId: objectIdSchema,
  }),
});

export const CreateCourseSchema = z.object({
  body: z
    .object({
      slug: slugSchema,
      title: z.string().trim().min(2, "Tên khóa học tối thiểu 2 ký tự").max(160),
      subtitle: z.string().trim().max(300).optional().nullable(),
      descriptionDoc: RichDocSchema.optional().nullable(),
      descriptionText: z.string().trim().max(20_000).default(""),
      outcomes: z.array(z.string().trim().min(1).max(200)).max(12).default([]),
      coverMediaId: objectIdSchema.optional().nullable(),
      levelTag: z.string().trim().max(80).optional().nullable(),
      skills: z.array(skillEnum).max(4).default([]),
      accessModel: accessModelEnum.default("pro_included"),
      priceVnd: z.coerce.number().int().min(0).optional().nullable(),
      defaultDurationDays: z.coerce.number().int().min(1).max(3650).optional().nullable(),
      unlockMode: unlockModeEnum.default("free_order"),
      status: courseStatusEnum.default("draft"),
      sortOrder: z.coerce.number().int().min(0).default(0),
    })
    .superRefine((val, ctx) => {
      if (
        (val.accessModel === "standalone" || val.accessModel === "pro_or_standalone") &&
        (val.priceVnd === undefined || val.priceVnd === null || val.priceVnd <= 0)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["priceVnd"],
          message: "Khóa học bán lẻ cần nhập giá bán VNĐ hợp lệ (> 0).",
        });
      }
    }),
});

export const UpdateCourseSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  body: z.object({
    slug: slugSchema.optional(),
    title: z.string().trim().min(2).max(160).optional(),
    subtitle: z.string().trim().max(300).optional().nullable(),
    descriptionDoc: RichDocSchema.optional().nullable(),
    descriptionText: z.string().trim().max(20_000).optional(),
    outcomes: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
    coverMediaId: objectIdSchema.optional().nullable(),
    levelTag: z.string().trim().max(80).optional().nullable(),
    skills: z.array(skillEnum).max(4).optional(),
    accessModel: accessModelEnum.optional(),
    priceVnd: z.coerce.number().int().min(0).optional().nullable(),
    defaultDurationDays: z.coerce.number().int().min(1).max(3650).optional().nullable(),
    unlockMode: unlockModeEnum.optional(),
    status: courseStatusEnum.optional(),
    sortOrder: z.coerce.number().int().min(0).optional(),
  }),
});

export const CreateChapterSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  body: z.object({
    title: z.string().trim().min(1, "Tên chương không được để trống").max(160),
    summary: z.string().trim().max(500).optional().nullable(),
    order: z.coerce.number().int().min(0).optional(),
  }),
});

export const UpdateChapterSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
    chapterId: objectIdSchema,
  }),
  body: z.object({
    title: z.string().trim().min(1).max(160).optional(),
    summary: z.string().trim().max(500).optional().nullable(),
    order: z.coerce.number().int().min(0).optional(),
  }),
});

export const ReorderChaptersSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  body: z.object({
    chapterIds: z.array(objectIdSchema).min(1).max(200),
  }),
});

const lessonVideoInputSchema = z.object({
  provider: z.enum(["youtube", "vimeo"]).optional(),
  sourceUrl: z.string().trim().url("Link video không hợp lệ").max(500),
  videoId: z.string().trim().max(100).optional(),
  durationSec: z.coerce.number().int().min(0).max(86_400).optional(),
  completionThresholdPct: z.coerce.number().int().min(50).max(95).default(80),
});

const lessonDocumentInputSchema = z.object({
  _id: objectIdSchema.optional(),
  title: z.string().trim().min(1, "Tên tài liệu không được để trống").max(160),
  category: docCategoryEnum.default("class_material"),
  mediaId: objectIdSchema,
  pageCount: z.coerce.number().int().min(1).max(5000).optional(),
});

export const CreateLessonSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  body: z.object({
    chapterId: objectIdSchema,
    title: z.string().trim().min(1, "Tên bài học không được để trống").max(160),
    order: z.coerce.number().int().min(0).optional(),
    isFreePreview: z.boolean().default(false),
    video: lessonVideoInputSchema.optional().nullable(),
    documents: z.array(lessonDocumentInputSchema).max(10).default([]),
    practiceExamId: objectIdSchema.optional().nullable(),
    requirePracticeSubmit: z.boolean().default(false),
    summaryDoc: RichDocSchema.optional().nullable(),
    summaryText: z.string().trim().max(20_000).optional().nullable(),
    status: lessonStatusEnum.default("published"),
  }),
});

export const UpdateLessonSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  body: z.object({
    chapterId: objectIdSchema.optional(),
    title: z.string().trim().min(1).max(160).optional(),
    order: z.coerce.number().int().min(0).optional(),
    isFreePreview: z.boolean().optional(),
    video: lessonVideoInputSchema.optional().nullable(),
    documents: z.array(lessonDocumentInputSchema).max(10).optional(),
    practiceExamId: objectIdSchema.optional().nullable(),
    requirePracticeSubmit: z.boolean().optional(),
    summaryDoc: RichDocSchema.optional().nullable(),
    summaryText: z.string().trim().max(20_000).optional().nullable(),
    status: lessonStatusEnum.optional(),
  }),
});

export const UpdateLessonWithIdParamSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
    lessonId: objectIdSchema,
  }),
  body: UpdateLessonSchema.shape.body,
});

export const ReorderLessonsSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  body: z.object({
    items: z
      .array(
        z.object({
          lessonId: objectIdSchema,
          chapterId: objectIdSchema,
          order: z.coerce.number().int().min(0),
        })
      )
      .min(1)
      .max(500),
  }),
});

export const GrantCourseEnrollmentSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  body: z
    .object({
      studentIds: z.array(objectIdSchema).max(500).optional(),
      classId: objectIdSchema.optional(),
      durationDays: z.coerce.number().int().min(1).max(3650).optional().nullable(),
    })
    .superRefine((val, ctx) => {
      if ((!val.studentIds || val.studentIds.length === 0) && !val.classId) {
        ctx.addIssue({
          code: "custom",
          message: "Cần chọn ít nhất một học viên hoặc một lớp học.",
        });
      }
    }),
});

export const UpdateCourseEnrollmentSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
    enrollmentId: objectIdSchema,
  }),
  body: z.object({
    expiresAt: z.iso.datetime().optional().nullable(),
    status: z.enum(["active", "expired", "revoked"]).optional(),
  }),
});

export const ListCourseEnrollmentsSchema = z.object({
  params: z.object({
    courseId: objectIdSchema,
  }),
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    status: z.enum(["active", "expired", "revoked"]).optional(),
  }),
});

export type ListPublicCoursesQuery = z.infer<typeof ListPublicCoursesSchema>["query"];
export type UpdateLessonProgressBody = z.infer<typeof UpdateLessonProgressSchema>["body"];
export type CreateCourseBody = z.infer<typeof CreateCourseSchema>["body"];
export type UpdateCourseBody = z.infer<typeof UpdateCourseSchema>["body"];
export type CreateChapterBody = z.infer<typeof CreateChapterSchema>["body"];
export type UpdateChapterBody = z.infer<typeof UpdateChapterSchema>["body"];
export type CreateLessonBody = z.infer<typeof CreateLessonSchema>["body"];
export type UpdateLessonBody = z.infer<typeof UpdateLessonWithIdParamSchema>["body"];
export type ReorderLessonsBody = z.infer<typeof ReorderLessonsSchema>["body"];
export type GrantCourseEnrollmentBody = z.infer<typeof GrantCourseEnrollmentSchema>["body"];
export type UpdateCourseEnrollmentBody = z.infer<typeof UpdateCourseEnrollmentSchema>["body"];
export type ListCourseEnrollmentsQuery = z.infer<typeof ListCourseEnrollmentsSchema>["query"];
