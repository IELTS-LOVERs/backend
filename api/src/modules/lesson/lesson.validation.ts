import { z } from "zod";
import { LESSON_STEP_KEYS } from "./lesson-progress.model.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const objectIdSchema = z
  .string()
  .trim()
  .regex(OBJECT_ID_REGEX, "ID không hợp lệ");

const LessonStepEnum = z.enum(LESSON_STEP_KEYS);

const AnswerKeySchema = z
  .string()
  .regex(/^[a-zA-Z0-9:_-]{1,80}$/, "Khóa câu trả lời không hợp lệ");

const DictationAnswersRecordSchema = z
  .record(AnswerKeySchema, z.string().max(200))
  .refine((obj) => Object.keys(obj).length <= 2000, {
    message: "Số lượng câu trả lời vượt quá giới hạn cho phép.",
  });

const PostVocabularyAnswersRecordSchema = z
  .record(AnswerKeySchema, z.string().max(500))
  .refine((obj) => Object.keys(obj).length <= 2000, {
    message: "Số lượng câu trả lời vượt quá giới hạn cho phép.",
  });

export const GetPreLessonSchema = z.object({
  params: z.object({
    examId: objectIdSchema,
  }),
});

export const CheckWarmupLessonSchema = z.object({
  params: z.object({
    examId: objectIdSchema,
  }),
  body: z.object({
    answers: z
      .array(
        z.object({
          questionId: objectIdSchema,
          value: z.string().max(500),
        })
      )
      .max(50),
  }),
});

export const AttemptIdParamSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
});

export const UpdateLessonProgressSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    currentStep: LessonStepEnum.optional(),
    completedStep: LessonStepEnum.optional(),
    dictationAnswers: DictationAnswersRecordSchema.optional(),
    postVocabularyAnswers: PostVocabularyAnswersRecordSchema.optional(),
    summaryText: z.string().max(3000).optional(),
    summaryUsedCardIds: z.array(objectIdSchema).max(20).optional(),
  }),
});

export const CheckAttemptLessonSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    step: z.enum(["dictation", "post_vocabulary"]),
    answers: PostVocabularyAnswersRecordSchema,
  }),
});

export type CheckWarmupLessonBody = z.infer<typeof CheckWarmupLessonSchema>["body"];
export type UpdateLessonProgressBody = z.infer<typeof UpdateLessonProgressSchema>["body"];
export type CheckAttemptLessonBody = z.infer<typeof CheckAttemptLessonSchema>["body"];
