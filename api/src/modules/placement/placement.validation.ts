import { z } from "zod";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const objectIdSchema = z
  .string()
  .trim()
  .regex(OBJECT_ID_REGEX, "ID không hợp lệ");

export const StartPlacementSchema = z.object({
  body: z.object({
    fullName: z.string().trim().min(2, "Họ và tên tối thiểu 2 ký tự").max(120),
    classLevelLabel: z
      .string()
      .trim()
      .min(1, "Vui lòng nhập lớp / trình độ hiện tại")
      .max(80),
    phone: z.string().trim().max(30).optional().nullable(),
    parentPhone: z
      .string()
      .trim()
      .min(1, "Vui lòng nhập SĐT phụ huynh")
      .max(30),
    targetBand: z.coerce
      .number()
      .min(0, "Band mục tiêu không hợp lệ")
      .max(9, "Band mục tiêu tối đa 9.0"),
    examDate: z.iso.date("Ngày dự kiến thi không hợp lệ (YYYY-MM-DD)"),
  }),
});

export const GetPlacementResultSchema = z.object({
  params: z.object({
    attemptId: objectIdSchema,
  }),
});

export const ListPlacementInvitationsSchema = z.object({
  query: z.object({
    status: z
      .enum(["assigned", "in_progress", "completed", "revoked"])
      .optional(),
    classId: objectIdSchema.optional(),
    examId: objectIdSchema.optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
  }),
});

export const CreatePlacementInvitationsSchema = z.object({
  body: z.object({
    studentIds: z
      .array(objectIdSchema)
      .min(1, "Cần chọn ít nhất 1 học viên.")
      .max(100, "Tối đa 100 học viên mỗi lần chỉ định."),
    examId: objectIdSchema,
    targetClassId: objectIdSchema.optional().nullable(),
    showScoreAfterSubmit: z.boolean().optional().default(true),
    note: z.string().trim().max(300).optional().nullable(),
  }),
});

export const UpdatePlacementInvitationSchema = z.object({
  params: z.object({
    id: objectIdSchema,
  }),
  body: z.object({
    action: z.enum(["revoke", "reopen"]),
  }),
});

export type StartPlacementBody = z.infer<typeof StartPlacementSchema>["body"];
export type ListPlacementInvitationsQuery = z.infer<
  typeof ListPlacementInvitationsSchema
>["query"];
export type CreatePlacementInvitationsBody = z.infer<
  typeof CreatePlacementInvitationsSchema
>["body"];
export type UpdatePlacementInvitationBody = z.infer<
  typeof UpdatePlacementInvitationSchema
>["body"];
