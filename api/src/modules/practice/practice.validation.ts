import { z } from "zod";
import {
  QuestionGroupTypeEnum,
  WritingTaskTypeEnum,
} from "../exams/exam.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export const CatalogQuerySchema = z.object({
  query: z.object({
    collectionName: z.string().max(120).optional(),
    skill: z.enum(["listening", "reading", "writing"]).optional(),
    part: z.coerce.number().int().min(1).max(4).optional(),
    questionType: z.union([QuestionGroupTypeEnum, WritingTaskTypeEnum]).optional(),
    writingTaskType: WritingTaskTypeEnum.optional(),
    status: z.enum(["not_started", "in_progress", "completed"]).optional(),
    search: z.string().max(200).optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
});

export const HeatmapQuerySchema = z.object({
  query: z.object({
    studentId: z.string().optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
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
export type HeatmapQuery = z.infer<typeof HeatmapQuerySchema>["query"];
export type WeeklyReportQuery = z.infer<typeof WeeklyReportQuerySchema>["query"];
export type WeeklyReportParams = z.infer<typeof WeeklyReportQuerySchema>["params"];
