import { z } from "zod";

const ALL_USER_STATUSES = [
  "pending",
  "active",
  "inactive",
  "suspended",
  "rejected",
] as const;

export const AdminResetPasswordSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID người dùng"),
  }),
  body: z.object({
    newPassword: z.string().min(8, "Mật khẩu mới tối thiểu 8 ký tự"),
  }),
});

export const UpdateProfileSchema = z.object({
  body: z.object({
    fullName: z.string().trim().min(2, "Họ và tên tối thiểu 2 ký tự").optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    targetBand: z.union([z.coerce.number().min(0).max(9), z.null()]).optional(),
    examDate: z.union([z.iso.date(), z.iso.datetime()]).nullable().optional(),
    avatarMediaId: z.string().nullable().optional(),
  }),
});

export const ListUsersSchema = z.object({
  query: z.object({
    role: z.enum(["student", "teacher", "admin"]).optional(),
    status: z.enum(ALL_USER_STATUSES).optional(),
    accountTier: z.enum(["free", "premium"]).optional(),
    search: z.string().max(100).optional(),
    sort: z.enum(["created_asc", "created_desc"]).optional(),
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
  }),
});

/**
 * Danh sách học sinh đã đăng ký, dành cho giáo viên (không phải trang quản trị).
 *
 * `unassigned=true` lọc ra những bạn chưa thuộc lớp nào — đây là nhóm giáo viên
 * cần thêm vào lớp.
 */
export const MILESTONE_KEYS = [
  "entrance",
  "midterm_1",
  "final_1",
  "midterm_2",
  "final_course",
] as const;

const nullableDateSchema = z
  .union([
    z.iso.datetime(),
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Ngày không hợp lệ (YYYY-MM-DD)"),
    z.null(),
  ])
  .optional();

const bandScoreNullable = z.number().min(0).max(9).nullable().optional();

export const MilestoneTestEntrySchema = z.object({
  milestoneKey: z.enum(MILESTONE_KEYS),
  label: z.string().trim().max(60).optional(),
  testDate: nullableDateSchema,
  listening: bandScoreNullable,
  reading: bandScoreNullable,
  writing: bandScoreNullable,
  speaking: bandScoreNullable,
  notes: z.string().trim().max(500).optional(),
});

export const ListStudentsSchema = z.object({
  query: z.object({
    status: z.enum(ALL_USER_STATUSES).optional(),
    accountTier: z.enum(["free", "premium"]).optional(),
    search: z.string().max(100).optional(),
    unassigned: z
      .enum(["true", "false"])
      .optional()
      .transform((value) => value === "true"),
    forClassPicker: z
      .enum(["true", "false"])
      .optional()
      .transform((value) => value === "true"),
    examSoon: z
      .enum(["true", "false"])
      .optional()
      .transform((value) => value === "true"),
    includeUpcomingCount: z
      .enum(["true", "false"])
      .optional()
      .transform((value) => value === "true"),
    excludeClassId: z.string().regex(/^[0-9a-fA-F]{24}$/).optional(),
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(200).default(20),
  }),
});

export const UpdateStudentTrackingSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID người dùng"),
  }),
  body: z.object({
    phone: z.string().trim().max(30).nullable().optional(),
    parentPhone: z.string().trim().max(30).nullable().optional(),
    classLevelLabel: z.string().trim().max(80).nullable().optional(),
    targetBand: z.number().min(0).max(9).nullable().optional(),
    examDate: nullableDateSchema,
    tuitionFee: z.string().trim().max(120).nullable().optional(),
    academicNotes: z.string().trim().max(2000).nullable().optional(),
    milestoneTests: z.array(MilestoneTestEntrySchema).max(10).optional(),
  }),
});

export const CreateUserSchema = z.object({
  body: z.object({
    email: z.email("Email không hợp lệ"),
    password: z.string().min(8, "Mật khẩu tối thiểu 8 ký tự"),
    fullName: z.string().min(2, "Họ tên tối thiểu 2 ký tự"),
    phone: z.string().optional(),
    role: z.enum(["teacher", "admin"]).default("teacher"),
    targetBand: z.coerce.number().min(0).max(9).optional(),
    accountTier: z.enum(["free", "premium"]).optional(),
  }),
});

export const UpdateUserStatusSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID người dùng"),
  }),
  body: z.object({
    status: z.enum(ALL_USER_STATUSES),
  }),
});

export const ApproveUserSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID người dùng"),
  }),
  body: z.object({
    accountTier: z.enum(["free", "premium"]).default("free"),
  }),
});

export const RejectUserSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID người dùng"),
  }),
  body: z.object({
    reason: z.string().trim().max(300, "Lý do tối đa 300 ký tự").optional(),
  }),
});

export const UpdateUserTierSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID người dùng"),
  }),
  body: z.object({
    accountTier: z.enum(["free", "premium"]),
  }),
});

const objectIdString = z.string().regex(/^[0-9a-fA-F]{24}$/, "ID không hợp lệ");

export const GetTeacherProfileSchema = z.object({
  params: z.object({
    id: objectIdString,
  }),
});

export const UpdateTeacherProfileSchema = z.object({
  params: z.object({
    id: objectIdString,
  }),
  body: z.object({
    mode: z.enum(["full", "grader"]),
    assignedClassIds: z.array(objectIdString).max(100).optional(),
    assignedStudentIds: z.array(objectIdString).max(2000).optional(),
    canGradeWriting: z.boolean().optional(),
    canGradeSpeaking: z.boolean().optional(),
    canGradePaidRequests: z.boolean().optional(),
  }),
});

export const GrantProSchema = z.object({
  params: z.object({
    id: z.string().trim().min(1, "Thiếu ID người dùng"),
  }),
  body: z.object({
    mode: z.enum(["trial", "duration", "lifetime"]),
    trialDays: z.coerce.number().int().min(1).max(365).optional(),
    durationDays: z.coerce.number().int().min(1).max(3650).optional(),
    classId: objectIdString.optional(),
    note: z.string().trim().max(500).optional(),
  }),
});

export { IssueWarningSchema, type IssueWarningBody } from "../warnings/warning.validation.js";

export type AdminResetPasswordBody = z.infer<typeof AdminResetPasswordSchema>["body"];
export type UpdateProfileBody = z.infer<typeof UpdateProfileSchema>["body"];
export type ListUsersQuery = z.infer<typeof ListUsersSchema>["query"];
export type ListStudentsQuery = z.infer<typeof ListStudentsSchema>["query"];
export type UpdateStudentTrackingBody = z.infer<typeof UpdateStudentTrackingSchema>["body"];
export type CreateUserBody = z.infer<typeof CreateUserSchema>["body"];
export type UpdateUserStatusBody = z.infer<typeof UpdateUserStatusSchema>["body"];
export type ApproveUserBody = z.infer<typeof ApproveUserSchema>["body"];
export type RejectUserBody = z.infer<typeof RejectUserSchema>["body"];
export type UpdateUserTierBody = z.infer<typeof UpdateUserTierSchema>["body"];
export type UpdateTeacherProfileBody = z.infer<typeof UpdateTeacherProfileSchema>["body"];
export type GrantProBody = z.infer<typeof GrantProSchema>["body"];
