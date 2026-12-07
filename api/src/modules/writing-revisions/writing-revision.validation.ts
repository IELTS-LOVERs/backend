import { z } from "zod";
import {
  MAX_REVISION_SUGGESTIONS,
  SUGGESTION_AUTHOR_ROLES,
  SUGGESTION_KINDS,
  SUGGESTION_RESOLVER_ROLES,
  SUGGESTION_STATUSES,
} from "./writing-revision.model.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = z.string().regex(OBJECT_ID_REGEX, "ID không hợp lệ.");

const taskSchema = z.coerce
  .number()
  .int()
  .refine((value) => value === 1 || value === 2, {
    message: "Task phải là 1 hoặc 2.",
  });

const SuggestionInputSchema = z.object({
  sid: z.string().trim().min(1, "Thiếu mã đề xuất (sid).").max(128),
  kind: z.enum(SUGGESTION_KINDS),
  authorId: objectIdSchema.optional(),
  authorRole: z.enum(SUGGESTION_AUTHOR_ROLES).optional(),
  authorName: z.string().trim().min(1).max(200).optional(),
  comment: z.string().trim().max(1000).optional(),
  status: z.enum(SUGGESTION_STATUSES),
  createdAt: z.union([z.date(), z.string().datetime()]).optional(),
  resolvedBy: objectIdSchema.optional(),
  resolvedRole: z.enum(SUGGESTION_RESOLVER_ROLES).optional(),
  resolvedAt: z.union([z.date(), z.string().datetime()]).optional(),
  aiErrorCategory: z.string().trim().max(64).optional(),
});

export const GetWritingRevisionsSchema = z.object({
  params: z.object({
    attemptId: objectIdSchema,
  }),
});

export const UpdateWritingRevisionSchema = z.object({
  params: z.object({
    attemptId: objectIdSchema,
    task: taskSchema,
  }),
  body: z.object({
    docJson: z.record(z.string(), z.unknown()),
    suggestions: z.array(SuggestionInputSchema).max(MAX_REVISION_SUGGESTIONS),
    baseVersion: z.number().int().min(0),
    publishedToStudent: z.boolean().optional(),
  }),
});

export const ResolveWritingSuggestionSchema = z.object({
  params: z.object({
    attemptId: objectIdSchema,
    task: taskSchema,
  }),
  body: z.object({
    sid: z.string().trim().min(1, "Thiếu mã đề xuất (sid).").max(128),
    action: z.enum(["accept", "reject", "reopen"]),
  }),
});

export const ImportAiSuggestionsSchema = z.object({
  params: z.object({
    attemptId: objectIdSchema,
    task: taskSchema,
  }),
  body: z
    .object({
      errorIndexes: z.array(z.number().int().min(0)).max(40).optional(),
    })
    .optional(),
});

export type GetWritingRevisionsParams = z.infer<typeof GetWritingRevisionsSchema>["params"];
export type UpdateWritingRevisionParams = z.infer<typeof UpdateWritingRevisionSchema>["params"];
export type UpdateWritingRevisionBody = z.infer<typeof UpdateWritingRevisionSchema>["body"];
export type ResolveWritingSuggestionParams = z.infer<typeof ResolveWritingSuggestionSchema>["params"];
export type ResolveWritingSuggestionBody = z.infer<typeof ResolveWritingSuggestionSchema>["body"];
export type ImportAiSuggestionsParams = z.infer<typeof ImportAiSuggestionsSchema>["params"];
export type ImportAiSuggestionsBody = NonNullable<z.infer<typeof ImportAiSuggestionsSchema>["body"]>;
