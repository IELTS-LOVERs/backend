import { z } from "zod";

export const ExamAnalyticsSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID đề thi"),
  }),
  query: z.object({
    classId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Mã lớp học không hợp lệ").optional(),
  }),
});

export const ClassAnalyticsSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID lớp học"),
  }),
  query: z.object({ range: z.enum(["30d", "90d", "all"]).optional() }),
});

export const StudentProgressSchema = z.object({
  query: z.object({
    studentId: z.string().optional(),
    limit: z.coerce.number().int().positive().max(500).default(100),
  }),
});

export type StudentProgressQueryInput = z.infer<typeof StudentProgressSchema>["query"];
