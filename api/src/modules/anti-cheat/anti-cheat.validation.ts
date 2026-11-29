import { z } from "zod";
import { ANTI_CHEAT_REVIEW_STATUSES } from "../attempts/attempt.model.js";

export const EXAM_EVENT_TYPES = [
  "TAB_SWITCH",
  "WINDOW_BLUR",
  "FULLSCREEN_EXIT",
  "RELOAD",
  "COPY",
  "PASTE",
  "CUT",
  "CONTEXT_MENU",
  "INTERRUPTION",
] as const;

export const LogExamEventSchema = z.object({
  body: z.object({
    attemptId: z.string().regex(/^[0-9a-fA-F]{24}$/, "ID bài làm không hợp lệ"),
    type: z.enum(EXAM_EVENT_TYPES),
    timestamp: z.iso.datetime().optional(),
    metadata: z
      .record(
        z.string().max(64),
        z.union([z.string().max(1024), z.number().finite(), z.boolean(), z.null()])
      )
      .refine(
        (m) => Object.keys(m).length <= 20 && JSON.stringify(m).length <= 4096,
        "Metadata vượt quá giới hạn cho phép"
      )
      .optional(),
  }),
});

export type LogExamEventBody = z.infer<typeof LogExamEventSchema>["body"];
export type ExamEventTypeInput = LogExamEventBody["type"];

export const SuspiciousReportSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(100).default(50),
    riskTier: z.enum(["low", "medium", "high", "actionable", "all"]).optional(),
    reviewStatus: z.enum([...ANTI_CHEAT_REVIEW_STATUSES, "resolved", "all"]).optional(),
    attemptStatus: z.enum(["in_progress", "submitted", "all"]).optional(),
    eventType: z.enum([...EXAM_EVENT_TYPES, "all"]).optional(),
    sort: z.enum(["risk_desc", "recent_desc"]).optional(),
    search: z.string().trim().max(120).optional(),
  }),
});

export type SuspiciousReportQuery = z.infer<typeof SuspiciousReportSchema>["query"];

export const TriageAttemptSchema = z.object({
  params: z.object({ attemptId: z.string().regex(/^[0-9a-fA-F]{24}$/, "ID bài làm không hợp lệ") }),
  body: z.object({
    status: z.enum(ANTI_CHEAT_REVIEW_STATUSES),
    note: z.string().trim().max(1000).optional(),
  }),
});
export type TriageAttemptBody = z.infer<typeof TriageAttemptSchema>["body"];
