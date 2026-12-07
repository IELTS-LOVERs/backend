import { z } from "zod";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = z.string().regex(OBJECT_ID_REGEX, "ID không hợp lệ");
const ALLOWED_MY_ATTEMPT_STATUSES = new Set([
  "in_progress",
  "submitted",
  "expired",
]);

export const StartAttemptSchema = z.object({
  body: z.object({
    examId: objectIdSchema,
    assignmentId: objectIdSchema.optional(),
    practiceMode: z.enum(["free", "premium"]).optional(),
    timerMode: z.enum(["default", "unlimited", "custom"]).optional(),
    customDurationMinutes: z.number().int().min(1).max(300).optional(),
  }),
});

const s2000 = z.string().max(2000);

export const TelemetryDeltaSchema = z.object({
  questionId: objectIdSchema,
  activeWritingMsDelta: z.number().int().min(0).max(3_600_000).optional(),
  keystrokesDelta: z.number().int().min(0).max(100_000).optional(),
  blockedPasteCountDelta: z.number().int().min(0).max(1000).optional(),
  suspectedInsertCountDelta: z.number().int().min(0).max(1000).optional(),
  structuredModeMsDelta: z.number().int().min(0).max(3_600_000).optional(),
});

export const UpsertWritingOutlineSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z
    .object({
      questionId: objectIdSchema,
      task: z.union([z.literal(1), z.literal(2)]),
      task1: z
        .object({
          diagramAbout: s2000.optional(),
          overview: s2000.optional(),
          bodyGroups: z
            .array(
              z.object({
                label: z.string().max(120),
                details: s2000,
              })
            )
            .max(3)
            .optional(),
        })
        .optional(),
      task2: z
        .object({
          position: s2000.optional(),
          organisation: z
            .enum(["parallel", "single_point", "counter_argument", "it_depends"])
            .optional(),
          paragraphs: z
            .array(
              z.object({
                point: s2000.optional(),
                explanation: s2000.optional(),
                example: s2000.optional(),
                link: s2000.optional(),
              })
            )
            .max(3)
            .optional(),
        })
        .optional(),
    })
    .refine((b) => (b.task === 1 ? !b.task2 : !b.task1), {
      message: "Dàn ý không khớp Task.",
    }),
});

export const AutosaveAnswersSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    answers: z
      .array(
        z.object({
          questionId: objectIdSchema,
          value: z.string().max(30_000, "Câu trả lời vượt quá độ dài cho phép"),
        })
      )
      .max(200, "Số lượng đáp án mỗi lần lưu tối đa 200 câu"),
    writingTelemetry: z.array(TelemetryDeltaSchema).max(2).optional(),
  }),
});

export const GetMyAttemptsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(10),
    status: z
      .string()
      .trim()
      .min(1, "Trạng thái không hợp lệ")
      .refine((raw) => {
        const parts = raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return (
          parts.length > 0 &&
          parts.every((part) => ALLOWED_MY_ATTEMPT_STATUSES.has(part))
        );
      }, "Trạng thái không hợp lệ")
      .transform((raw) =>
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .join(",")
      )
      .optional(),
    examId: objectIdSchema.optional(),
    examKind: z.enum(["practice", "mock"]).optional(),
    skill: z.enum(["listening", "reading", "writing", "speaking"]).optional(),
    search: z.string().trim().max(120).optional(),
  }),
});

export const ListSubmissionsSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
    search: z.string().trim().max(120).optional(),
    classId: objectIdSchema.optional(),
    examKind: z.enum(["practice", "mock"]).optional(),
    skill: z.enum(["listening", "reading", "writing", "speaking"]).optional(),
    suspicious: z.enum(["true", "false"]).optional(),
    gradingStatus: z.enum(["all", "pending_writing", "pending_speaking", "graded"]).optional(),
    studentId: objectIdSchema.optional(),
    examId: objectIdSchema.optional(),
  }),
});

export type StartAttemptBody = z.infer<typeof StartAttemptSchema>["body"];
export type AutosaveAnswersBody = z.infer<typeof AutosaveAnswersSchema>["body"];
export type AutosaveAnswersParams = z.infer<typeof AutosaveAnswersSchema>["params"];
export type TelemetryDeltaInput = z.infer<typeof TelemetryDeltaSchema>;
export type UpsertWritingOutlineBody = z.infer<typeof UpsertWritingOutlineSchema>["body"];
export type UpsertWritingOutlineParams = z.infer<typeof UpsertWritingOutlineSchema>["params"];
export type GetMyAttemptsQuery = z.infer<typeof GetMyAttemptsSchema>["query"];
export type ListSubmissionsQuery = z.infer<typeof ListSubmissionsSchema>["query"];

