import { z } from "zod";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

function objectIdSchema(message: string) {
  return z.string().regex(OBJECT_ID_REGEX, message);
}

export const CreateAssignmentSchema = z.object({
  body: z
    .object({
      examId: objectIdSchema("ID đề thi không hợp lệ"),
      allowPractice: z.boolean().optional(),
      classId: objectIdSchema("ID lớp học không hợp lệ").optional(),
      studentId: objectIdSchema("ID học sinh không hợp lệ").optional(),
      deadline: z.iso.datetime().optional(),
      maxAttempts: z.coerce.number().int().min(1).max(10).optional().default(1),
      shuffleQuestions: z.boolean().optional().default(false),
      showScoreAfterSubmit: z.boolean().optional().default(true),
    })
    .refine((data) => Boolean(data.classId || data.studentId), {
      message: "Cần chọn giao cho lớp (classId) hoặc học sinh (studentId)",
    })
    .refine((data) => !(data.classId && data.studentId), {
      message: "Không thể giao đồng thời cho cả lớp và học sinh cụ thể",
    }),
});

export const UpdateAssignmentSchema = z.object({
  params: z.object({ id: objectIdSchema("ID bài tập không hợp lệ") }),
  body: z
    .object({
      deadline: z.iso.datetime().nullable().optional(),
      status: z.enum(["active", "archived"]).optional(),
      maxAttempts: z.coerce.number().int().min(1).max(10).optional(),
      shuffleQuestions: z.boolean().optional(),
      showScoreAfterSubmit: z.boolean().optional(),
    })
    .refine(
      (data) =>
        data.deadline !== undefined ||
        data.status !== undefined ||
        data.maxAttempts !== undefined ||
        data.shuffleQuestions !== undefined ||
        data.showScoreAfterSubmit !== undefined,
      {
        message: "Cần cung cấp ít nhất một trường để cập nhật",
      }
    ),
});

export const BulkCreateAssignmentSchema = z.object({
  body: z.object({
    examId: objectIdSchema("ID đề thi không hợp lệ"),
    allowPractice: z.boolean().optional(),
    classIds: z
      .array(objectIdSchema("ID lớp học không hợp lệ"))
      .min(1, "Cần chọn ít nhất một lớp học")
      .max(50, "Chỉ có thể giao tối đa 50 lớp mỗi lần"),
    deadline: z.iso.datetime().optional(),
    maxAttempts: z.coerce.number().int().min(1).max(10).optional().default(1),
    shuffleQuestions: z.boolean().optional().default(false),
    showScoreAfterSubmit: z.boolean().optional().default(true),
  }),
});

export type CreateAssignmentBody = z.infer<typeof CreateAssignmentSchema>["body"];
export type BulkCreateAssignmentBody = z.infer<typeof BulkCreateAssignmentSchema>["body"];
export type UpdateAssignmentBody = z.infer<typeof UpdateAssignmentSchema>["body"];

export const ListAssignmentsQuerySchema = z.object({
  query: z.object({
    classId: objectIdSchema("ID lớp học không hợp lệ").optional(),
    examId: objectIdSchema("ID đề thi không hợp lệ").optional(),
    status: z.enum(["active", "archived"]).optional(),
    kind: z.enum(["practice", "mock"]).optional(),
    type: z.enum(["practice", "exam", "mock"]).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
});

export type ListAssignmentsQuery = z.infer<typeof ListAssignmentsQuerySchema>["query"];

// REQ-001: học sinh lọc bài tập của mình theo lớp, trạng thái nộp, và loại bài (luyện tập / đề thi).
export const MyAssignmentsQuerySchema = z.object({
  query: z.object({
    classId: objectIdSchema("ID lớp học không hợp lệ").optional(),
    status: z
      .enum(["all", "not_started", "in_progress", "submitted", "expired"])
      .optional(),
    kind: z.enum(["practice", "mock"]).optional(),
    type: z.enum(["practice", "exam", "mock"]).optional(),
  }),
});

export type MyAssignmentsQuery = z.infer<typeof MyAssignmentsQuerySchema>["query"];
