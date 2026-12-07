import { z } from "zod";
import { normalizeLexeme } from "../../common/utils/lexeme.util.js";
import { VOCABULARY_PART_OF_SPEECH } from "../exams/exam.model.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export const objectIdSchema = z
  .string()
  .trim()
  .regex(OBJECT_ID_REGEX, "ID không hợp lệ");

export const PartOfSpeechEnum = z.enum(VOCABULARY_PART_OF_SPEECH);

export const TagSchema = z
  .string()
  .trim()
  .min(1, "Nhãn không được rỗng.")
  .max(30, "Nhãn tối đa 30 ký tự.")
  .transform((value) => value.toLowerCase());

export const VOCAB_STATUS_FILTERS = [
  "new",
  "learning",
  "mastered",
  "archived",
  "due",
] as const;

export const VOCAB_SORT_MODES = ["created_desc", "next_review", "alpha"] as const;

const SaveExamCardSourceBodySchema = z.object({
  source: z.object({
    type: z.enum(["exam_card", "post_resources"]),
    examId: objectIdSchema,
    cardId: objectIdSchema,
    attemptId: objectIdSchema.optional(),
  }),
  tags: z.array(TagSchema).max(10).optional(),
  contextSentence: z.string().trim().max(1000).optional(),
});

const SaveFreeformBodySchema = z.object({
  word: z
    .string()
    .trim()
    .min(1, "Từ vựng không được để trống.")
    .max(120, "Từ vựng tối đa 120 ký tự.")
    .refine((value) => normalizeLexeme(value).length > 0, {
      message: "Từ vựng không hợp lệ.",
    }),
  meaningVi: z
    .string()
    .trim()
    .min(1, "Nghĩa tiếng Việt không được để trống.")
    .max(500, "Nghĩa tiếng Việt tối đa 500 ký tự."),
  ipa: z.string().trim().max(120).optional(),
  partOfSpeech: PartOfSpeechEnum.optional(),
  meaningEn: z.string().trim().max(500).optional(),
  examples: z.array(z.string().trim().min(1).max(300)).max(5).optional(),
  synonyms: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
  antonyms: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
  contextSentence: z.string().trim().max(1000).optional(),
  tags: z.array(TagSchema).max(10).optional(),
  note: z.string().trim().max(1000).optional(),
  source: z.object({
    type: z.enum([
      "dictionary",
      "speaking_builder",
      "writing_collocation",
      "manual",
    ]),
    examId: objectIdSchema.optional(),
    attemptId: objectIdSchema.optional(),
  }),
});

export const SaveVocabularySchema = z.object({
  body: z.union([SaveExamCardSourceBodySchema, SaveFreeformBodySchema]),
});

export const BulkSaveVocabularySchema = z.object({
  body: z.object({
    source: z.object({
      type: z.enum(["exam_card", "post_resources"]),
      examId: objectIdSchema,
      attemptId: objectIdSchema.optional(),
    }),
    cardIds: z.array(objectIdSchema).min(1).max(50),
  }),
});

export const ListVocabularyQuerySchema = z.object({
  query: z.object({
    status: z.enum(VOCAB_STATUS_FILTERS).optional(),
    tag: z.string().trim().max(30).optional(),
    search: z.string().trim().max(60).optional(),
    sort: z.enum(VOCAB_SORT_MODES).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
});

export const ExistsVocabularyQuerySchema = z.object({
  query: z.object({
    keys: z
      .string()
      .max(15000)
      .optional()
      .default("")
      .refine(
        (raw) =>
          raw
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean).length <= 100,
        { message: "Tối đa 100 khóa mỗi lần kiểm tra." }
      ),
  }),
});

export const ReviewQueueQuerySchema = z.object({
  query: z.object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
});

export const ReviewVocabularySchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    quality: z.union([
      z.literal(1),
      z.literal(3),
      z.literal(4),
      z.literal(5),
    ]),
    reviewedAt: z.iso.datetime(),
    clientReviewId: z.string().uuid(),
  }),
});

export const UpdateVocabularySchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    meaningVi: z.string().trim().min(1).max(500).optional(),
    examples: z.array(z.string().trim().min(1).max(300)).max(5).optional(),
    tags: z.array(TagSchema).max(10).optional(),
    note: z.string().trim().max(1000).nullable().optional(),
    archived: z.boolean().optional(),
  }),
});

export const VocabularyIdParamSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
});

export type SaveVocabularyBody = z.infer<typeof SaveVocabularySchema>["body"];
export type BulkSaveVocabularyBody = z.infer<
  typeof BulkSaveVocabularySchema
>["body"];
export type ListVocabularyQuery = z.infer<
  typeof ListVocabularyQuerySchema
>["query"];
export type ExistsVocabularyQuery = z.infer<
  typeof ExistsVocabularyQuerySchema
>["query"];
export type ReviewQueueQuery = z.infer<typeof ReviewQueueQuerySchema>["query"];
export type ReviewVocabularyBody = z.infer<
  typeof ReviewVocabularySchema
>["body"];
export type UpdateVocabularyBody = z.infer<
  typeof UpdateVocabularySchema
>["body"];
