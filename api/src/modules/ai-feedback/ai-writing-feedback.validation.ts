import { z } from "zod";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = z.string().regex(OBJECT_ID_REGEX, "ID không hợp lệ.");

export const RequestWritingFeedbackSchema = z.object({
  body: z.object({
    attemptId: objectIdSchema,
  }),
});

export const GetWritingFeedbackSchema = z.object({
  params: z.object({
    attemptId: objectIdSchema,
  }),
});

export type RequestWritingFeedbackBody = z.infer<typeof RequestWritingFeedbackSchema>["body"];
export type GetWritingFeedbackParams = z.infer<typeof GetWritingFeedbackSchema>["params"];
