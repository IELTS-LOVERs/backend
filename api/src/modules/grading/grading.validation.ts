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
const CriteriaCommentSchema = z.string().trim().max(2000).optional();
const CommonCriteriaCommentsSchema = z.object({
  cc: CriteriaCommentSchema,
  lr: CriteriaCommentSchema,
  gra: CriteriaCommentSchema,
});
const Task1CriteriaCommentsSchema = CommonCriteriaCommentsSchema.extend({
  ta: CriteriaCommentSchema,
});
const Task2CriteriaCommentsSchema = CommonCriteriaCommentsSchema.extend({
  tr: CriteriaCommentSchema,
});

export const GradeWritingSchema = z.object({
  body: z
    .object({
      attemptId: z.string().regex(OBJECT_ID_REGEX, "ID bài làm không hợp lệ"),
      task1: TaskGradeSchema.extend({
        criteria: CriteriaSchema.extend({ ta: BandSchema }).optional(),
        criteriaComments: Task1CriteriaCommentsSchema.optional(),
      }).optional(),
      task2: TaskGradeSchema.extend({
        criteria: CriteriaSchema.extend({ tr: BandSchema }).optional(),
        criteriaComments: Task2CriteriaCommentsSchema.optional(),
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
    excludeClaimed: z.enum(["true", "false"]).optional(),
  }),
});

export const CreateGradingClaimSchema = z.object({
  body: z.object({
    attemptId: z.string().regex(OBJECT_ID_REGEX, "ID bài làm không hợp lệ"),
    kind: z.enum(["writing", "speaking"]).default("writing"),
    forceTakeOver: z.boolean().optional(),
  }),
});

export const ReleaseGradingClaimParamsSchema = z.object({
  params: z.object({
    attemptId: z.string().regex(OBJECT_ID_REGEX, "ID bài làm không hợp lệ"),
    kind: z.enum(["writing", "speaking"]),
  }),
});

export type GradeWritingBody = z.infer<typeof GradeWritingSchema>["body"];
export type TaskGradeBody = z.infer<typeof TaskGradeSchema>;
export type PendingGradingQuery = z.infer<typeof PendingGradingQuerySchema>["query"];
export type CreateGradingClaimBody = z.infer<typeof CreateGradingClaimSchema>["body"];
export type ReleaseGradingClaimParams = z.infer<typeof ReleaseGradingClaimParamsSchema>["params"];
