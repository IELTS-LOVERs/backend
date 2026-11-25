import { describe, expect, it } from "vitest";
import { IssueWarningSchema } from "./warning.validation.js";

describe("IssueWarningSchema", () => {
  const validId = "66e85d1c262f3b9200000001";

  it("accepts and trims valid warning payload with optional classId and assignmentId", () => {
    const result = IssueWarningSchema.safeParse({
      params: { id: validId },
      body: {
        reason: "   Không nộp bài tập đúng hạn   ",
        classId: "66e85d1c262f3b9200000002",
        assignmentId: "66e85d1c262f3b9200000003",
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.body.reason).toBe("Không nộp bài tập đúng hạn");
    expect(result.data.body.classId).toBe("66e85d1c262f3b9200000002");
    expect(result.data.body.assignmentId).toBe("66e85d1c262f3b9200000003");
  });

  it("rejects missing params.id", () => {
    const result = IssueWarningSchema.safeParse({
      params: { id: "" },
      body: { reason: "Lý do hợp lệ" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects reason shorter than 3 characters after trimming", () => {
    const result = IssueWarningSchema.safeParse({
      params: { id: validId },
      body: { reason: "  ab  " },
    });

    expect(result.success).toBe(false);
  });

  it("rejects reason longer than 500 characters", () => {
    const result = IssueWarningSchema.safeParse({
      params: { id: validId },
      body: { reason: "a".repeat(501) },
    });

    expect(result.success).toBe(false);
  });
});
