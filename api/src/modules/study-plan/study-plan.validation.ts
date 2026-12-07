import { z } from "zod";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const objectIdSchema = z
  .string()
  .trim()
  .regex(OBJECT_ID_REGEX, "ID không hợp lệ");

export const CreateStudyPlanSchema = z.object({
  body: z.object({
    targetBand: z.coerce
      .number()
      .min(4, "Band mục tiêu tối thiểu là 4.0")
      .max(9, "Band mục tiêu tối đa là 9.0")
      .refine(
        (v) => Math.abs(v * 2 - Math.round(v * 2)) < 1e-9,
        "Band mục tiêu phải là bội số của 0.5"
      ),
    examDate: z.iso.date("Ngày dự kiến thi không hợp lệ (YYYY-MM-DD)"),
    weeklyHours: z.coerce
      .number()
      .min(1, "Số giờ học mỗi tuần tối thiểu là 1")
      .max(40, "Số giờ học mỗi tuần tối đa là 40"),
    preferredDays: z
      .array(z.coerce.number().int().min(0).max(6))
      .min(1, "Cần chọn ít nhất 1 ngày học trong tuần")
      .max(7, "Tối đa 7 ngày trong tuần")
      .refine(
        (days) => new Set(days).size === days.length,
        "Ngày học trong tuần không được trùng lặp"
      ),
    focusSkills: z
      .array(z.enum(["listening", "reading", "writing", "speaking"]))
      .optional()
      .default([]),
  }),
});

export const StudentStudyPlanParamSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
});

export type CreateStudyPlanBody = z.infer<typeof CreateStudyPlanSchema>["body"];
