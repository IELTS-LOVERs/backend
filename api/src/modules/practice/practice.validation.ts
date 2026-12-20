import { z } from "zod";
import {
  QuestionGroupTypeEnum,
  WritingTaskTypeEnum,
} from "../exams/exam.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const ALLOWED_QUESTION_TYPE_SET = new Set<string>([
  ...QuestionGroupTypeEnum.options,
  ...WritingTaskTypeEnum.options,
  "rare",
]);

function parseQuestionTypesCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

const QuestionTypesCsvSchema = z
  .string()
  .max(600)
  .superRefine((value, ctx) => {
    const tokens = parseQuestionTypesCsv(value);
    if (tokens.length > 10) {
      ctx.addIssue({
        code: "custom",
        message: "Tối đa 10 dạng câu hỏi mỗi lần lọc.",
      });
    }
    for (const token of tokens) {
      if (!ALLOWED_QUESTION_TYPE_SET.has(token)) {
        ctx.addIssue({
          code: "custom",
          message: `Dạng câu hỏi "${token}" không hợp lệ.`,
        });
      }
    }
  })
  .transform((value) => parseQuestionTypesCsv(value));

export const CatalogSkillEnum = z.enum(["listening", "reading", "writing", "speaking"]);

export const CatalogSortEnum = z.enum([
  "curriculum",
  "group",
  "date_desc",
  "date_asc",
  "title_asc",
  "title_desc",
  "newest",
  "popular",
]);

export const CatalogQuerySchema = z.object({
  query: z.object({
    collectionName: z.string().max(120).optional(),
    skill: CatalogSkillEnum.optional(),
    part: z.coerce
      .number()
      .int()
      .refine((v) => v === -1 || (v >= 1 && v <= 4), "Phần thi không hợp lệ")
      .optional(),
    questionType: z
      .union([QuestionGroupTypeEnum, WritingTaskTypeEnum, z.literal("rare")])
      .optional(),
    questionTypes: QuestionTypesCsvSchema.optional(),
    writingTaskType: z.union([WritingTaskTypeEnum, z.literal("rare")]).optional(),
    topic: z.string().trim().max(40).optional(),
    sort: CatalogSortEnum.optional(),
    status: z.enum(["not_started", "in_progress", "completed"]).optional(),
    search: z.string().max(200).optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
});

export const TopicsQuerySchema = z.object({
  query: z.object({
    skill: CatalogSkillEnum.optional(),
  }),
});

export const HeatmapQuerySchema = z.object({
  query: z.object({
    studentId: z.string().optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    days: z.coerce.number().int().min(1).max(366).optional(),
    // Backward compatibility aliases
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
  }),
});

export const WeeklyReportQuerySchema = z.object({
  params: z.object({
    classId: z.string().regex(OBJECT_ID_REGEX, "Mã lớp học không hợp lệ"),
  }),
  query: z.object({
    weekStart: z.iso.date().optional(),
    studentId: z.string().optional(),
  }),
});

export const IndividualWeeklyReportQuerySchema = z.object({
  params: WeeklyReportQuerySchema.shape.params.extend({
    studentId: z.string().regex(OBJECT_ID_REGEX, "Mã học viên không hợp lệ"),
  }),
  query: z.object({ weekStart: z.iso.date().optional() }),
});

export type CatalogQuery = z.infer<typeof CatalogQuerySchema>["query"];
export type TopicsQuery = z.infer<typeof TopicsQuerySchema>["query"];
export type HeatmapQuery = z.infer<typeof HeatmapQuerySchema>["query"];
export type WeeklyReportQuery = z.infer<typeof WeeklyReportQuerySchema>["query"];
export type WeeklyReportParams = z.infer<typeof WeeklyReportQuerySchema>["params"];
