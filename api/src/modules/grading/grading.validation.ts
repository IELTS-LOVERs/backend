import { z } from "zod";
import { WRITING_ERROR_TAGS } from "./writing-review.model.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const BandSchema = z
    .number()
    .min(0)
    .max(9)
    .refine((score) => Number.isInteger(score * 2), {
      message: "Điểm Writing phải theo bước 0.5.",
    });
const TaskGradeSchema = z.object({
  score: BandSchema,
  comment: z.string().optional(),
});
const CriteriaSchema = z.object({ cc: BandSchema, lr: BandSchema, gra: BandSchema });

export const GradeWritingSchema = z.object({
  body: z
    .object({
      attemptId: z.string().regex(OBJECT_ID_REGEX, "ID bài làm không hợp lệ"),
      task1: TaskGradeSchema.extend({
        criteria: CriteriaSchema.extend({ ta: BandSchema }).optional(),
      }).optional(),
      task2: TaskGradeSchema.extend({
        criteria: CriteriaSchema.extend({ tr: BandSchema }).optional(),
      }).optional(),
      errorTags: z.array(z.enum(WRITING_ERROR_TAGS)).max(WRITING_ERROR_TAGS.length).optional(),
      generalFeedback: z.string().optional(),
    })
    .refine((data) => data.task1 !== undefined || data.task2 !== undefined, {
      message: "Phải nhập điểm cho ít nhất một Task Writing",
    }),
});

export const PendingGradingQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(100).optional(),
    classId: z.string().regex(OBJECT_ID_REGEX, "ID lớp học không hợp lệ").optional(),
    examId: z.string().regex(OBJECT_ID_REGEX, "ID đề thi không hợp lệ").optional(),
    search: z.string().trim().max(120).optional(),
    suspicious: z.enum(["true", "false"]).optional(),
  }),
});

export type GradeWritingBody = z.infer<typeof GradeWritingSchema>["body"];
export type TaskGradeBody = z.infer<typeof TaskGradeSchema>;
export type PendingGradingQuery = z.infer<typeof PendingGradingQuerySchema>["query"];
