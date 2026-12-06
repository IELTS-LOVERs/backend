import { z } from "zod";

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Giờ không hợp lệ");
const scheduleSession = z
  .object({
    dayOfWeek: z.number().int().min(0).max(6),
    startTime: time.optional(),
    endTime: time.optional(),
  })
  .refine((s) => !s.startTime || !s.endTime || s.startTime < s.endTime, {
    message: "Giờ kết thúc phải sau giờ bắt đầu",
  });
const classMetadata = {
  targetBand: z.number().min(0).max(9).multipleOf(0.5).nullable().optional(),
  level: z.string().trim().max(60).nullable().optional(),
  schedule: z
    .object({
      daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).optional(),
      startTime: time.optional(),
      endTime: time.optional(),
      sessions: z.array(scheduleSession).max(14).optional(),
      timezone: z.string().max(60).optional(),
      nextSessionAt: z.iso.datetime().optional(),
    })
    .refine((s) => !s.startTime || !s.endTime || s.startTime < s.endTime, {
      message: "Giờ kết thúc phải sau giờ bắt đầu",
    })
    .nullable()
    .optional(),
  startDate: z.union([z.iso.date(), z.iso.datetime()]).nullable().optional(),
  endDate: z.union([z.iso.date(), z.iso.datetime()]).nullable().optional(),
  status: z.enum(["active", "archived"]).optional(),
};

export const CreateClassSchema = z.object({
  body: z.object({
    ...classMetadata,
    name: z.string().min(2, "Tên lớp tối thiểu 2 ký tự"),
    description: z.string().optional(),
  }),
});

export const UpdateClassSchema = z.object({
  params: z.object({ id: z.string().min(1, "Thiếu ID lớp học") }),
  body: z
    .object({
      ...classMetadata,
      name: z.string().min(2, "Tên lớp tối thiểu 2 ký tự").optional(),
      description: z.string().optional(),
    })
    .refine((data) => Object.values(data).some((value) => value !== undefined), {
      message: "Cần cung cấp ít nhất một trường để cập nhật",
    }),
});

export const JoinClassSchema = z.object({
  body: z.object({
    code: z.string().length(6, "Mã lớp gồm 6 ký tự"),
  }),
});

export const AddStudentSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID lớp học"),
  }),
  body: z.object({
    email: z.email("Email không hợp lệ"),
  }),
});

export const BatchAddStudentsSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID lớp học"),
  }),
  body: z
    .object({
      studentIds: z
        .array(z.string().regex(/^[0-9a-fA-F]{24}$/, "ID học sinh không hợp lệ"))
        .max(100)
        .optional(),
      emails: z.array(z.email("Email không hợp lệ")).max(100).optional(),
    })
    .refine(
      (body) => (body.studentIds?.length ?? 0) > 0 || (body.emails?.length ?? 0) > 0,
      { message: "Cần chọn ít nhất một học sinh hoặc nhập email." }
    ),
});

export type CreateClassBody = z.infer<typeof CreateClassSchema>["body"];
export type UpdateClassBody = z.infer<typeof UpdateClassSchema>["body"];
export type JoinClassBody = z.infer<typeof JoinClassSchema>["body"];
export type AddStudentBody = z.infer<typeof AddStudentSchema>["body"];
export type BatchAddStudentsBody = z.infer<typeof BatchAddStudentsSchema>["body"];
