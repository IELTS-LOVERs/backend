import { describe, expect, it } from "vitest";
import {
  AdminResetPasswordSchema,
  ListStudentsSchema,
  UpdateTeacherProfileSchema,
} from "./user.validation.js";

describe("AdminResetPasswordSchema", () => {
  it("accepts valid reset password input", () => {
    const result = AdminResetPasswordSchema.safeParse({
      params: { id: "66e85d1c262f3b9200000001" },
      body: { newPassword: "supersecretpass" },
    });

    expect(result.success).toBe(true);
  });

  it("rejects short password or empty id", () => {
    const result = AdminResetPasswordSchema.safeParse({
      params: { id: "" },
      body: { newPassword: "short" },
    });

    expect(result.success).toBe(false);
  });
});

describe("ListStudentsSchema", () => {
  it("defaults to page 1 and 20 students per page", () => {
    const result = ListStudentsSchema.safeParse({ query: {} });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.query.page).toBe(1);
    expect(result.data.query.limit).toBe(20);
    expect(result.data.query.unassigned).toBe(false);
  });

  it("parses the unassigned flag from the query string", () => {
    const withFlag = ListStudentsSchema.safeParse({ query: { unassigned: "true" } });
    const withoutFlag = ListStudentsSchema.safeParse({ query: { unassigned: "false" } });

    expect(withFlag.success).toBe(true);
    expect(withoutFlag.success).toBe(true);
    if (!withFlag.success || !withoutFlag.success) return;
    expect(withFlag.data.query.unassigned).toBe(true);
    expect(withoutFlag.data.query.unassigned).toBe(false);
  });

  it("rejects an invalid unassigned value", () => {
    const result = ListStudentsSchema.safeParse({ query: { unassigned: "maybe" } });

    expect(result.success).toBe(false);
  });
});

describe("UpdateTeacherProfileSchema", () => {
  const validId = "66e85d1c262f3b9200000001";
  const validClassId = "66e85d1c262f3b9200000002";
  const validStudentId = "66e85d1c262f3b9200000003";

  it("accepts valid full and grader payloads", () => {
    const full = UpdateTeacherProfileSchema.safeParse({
      params: { id: validId },
      body: { mode: "full" },
    });
    expect(full.success).toBe(true);

    const grader = UpdateTeacherProfileSchema.safeParse({
      params: { id: validId },
      body: {
        mode: "grader",
        assignedClassIds: [validClassId],
        assignedStudentIds: [validStudentId],
        canGradeWriting: true,
        canGradeSpeaking: false,
        canGradePaidRequests: true,
      },
    });
    expect(grader.success).toBe(true);
  });

  it("rejects invalid mode or non-ObjectId IDs", () => {
    const badMode = UpdateTeacherProfileSchema.safeParse({
      params: { id: validId },
      body: { mode: "super_grader" },
    });
    expect(badMode.success).toBe(false);

    const badClassId = UpdateTeacherProfileSchema.safeParse({
      params: { id: validId },
      body: { mode: "grader", assignedClassIds: ["not-an-objectid"] },
    });
    expect(badClassId.success).toBe(false);
  });
});
