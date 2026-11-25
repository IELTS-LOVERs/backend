import { z } from "zod";

export const IssueWarningSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID học sinh"),
  }),
  body: z.object({
    reason: z
      .string()
      .trim()
      .min(3, "Nội dung cảnh cáo tối thiểu 3 ký tự")
      .max(500, "Nội dung cảnh cáo tối đa 500 ký tự"),
    classId: z.string().optional(),
    assignmentId: z.string().optional(),
  }),
});

export type IssueWarningBody = z.infer<typeof IssueWarningSchema>["body"];
