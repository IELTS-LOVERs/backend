import { describe, expect, it } from "vitest";
import { type ValidationError } from "mongoose";
import { UserModel, type UserRole, type UserStatus } from "./user.model.js";

describe("UserModel", () => {
  it("registers expected schema paths", () => {
    expect(UserModel.modelName).toBe("User");
    expect(UserModel.schema.path("email")).toBeDefined();
    expect(UserModel.schema.path("passwordHash")).toBeDefined();
    expect(UserModel.schema.path("fullName")).toBeDefined();
    expect(UserModel.schema.path("phone")).toBeDefined();
    expect(UserModel.schema.path("role")).toBeDefined();
    expect(UserModel.schema.path("targetBand")).toBeDefined();
    expect(UserModel.schema.path("avatarMediaId")).toBeDefined();
    expect(UserModel.schema.path("status")).toBeDefined();
    expect(UserModel.schema.path("tokenVersion")).toBeDefined();
    expect(UserModel.schema.path("activeSessionId")).toBeDefined();
    expect(UserModel.schema.path("refreshSessions")).toBeDefined();
  });

  it("requires email, passwordHash, and fullName", async () => {
    let error: ValidationError | undefined;
    try {
      await new UserModel({}).validate();
    } catch (err) {
      error = err as ValidationError;
    }

    expect(error?.errors.email).toBeDefined();
    expect(error?.errors.passwordHash).toBeDefined();
    expect(error?.errors.fullName).toBeDefined();
  });

  it("applies defaults for role and status", async () => {
    const doc = new UserModel({
      email: "test@example.com",
      passwordHash: "hashed123",
      fullName: "Test User",
    });

    await expect(doc.validate()).resolves.toBeUndefined();
    expect(doc.role).toBe("student");
    expect(doc.status).toBe("active");
    expect(doc.tokenVersion).toBe(0);
  });

  it("rejects invalid role or status enum values", async () => {
    const doc = new UserModel({
      email: "test@example.com",
      passwordHash: "hashed123",
      fullName: "Test User",
      role: "superman" as unknown as UserRole,
      status: "deleted" as unknown as UserStatus,
    });

    let error: ValidationError | undefined;
    try {
      await doc.validate();
    } catch (err) {
      error = err as ValidationError;
    }

    expect(error?.errors.role).toBeDefined();
    expect(error?.errors.status).toBeDefined();
  });

  it("registers teacherProfile schema paths, indexes, and defaults without setting it on legacy users", async () => {
    expect(UserModel.schema.path("teacherProfile")).toBeDefined();
    expect(UserModel.schema.path("teacherProfile.mode")).toBeDefined();
    expect(UserModel.schema.path("teacherProfile.assignedClassIds")).toBeDefined();
    expect(UserModel.schema.path("teacherProfile.assignedStudentIds")).toBeDefined();
    expect(UserModel.schema.path("teacherProfile.canGradeWriting")).toBeDefined();
    expect(UserModel.schema.path("teacherProfile.canGradeSpeaking")).toBeDefined();
    expect(UserModel.schema.path("teacherProfile.canGradePaidRequests")).toBeDefined();

    const indexes = UserModel.schema.indexes().map(([fields]) => fields);
    expect(indexes).toContainEqual({ "teacherProfile.mode": 1, role: 1 });
    expect(indexes).toContainEqual({ "teacherProfile.assignedClassIds": 1 });

    const legacyTeacher = new UserModel({
      email: "legacy@example.com",
      passwordHash: "hashed123",
      fullName: "Legacy Teacher",
      role: "teacher",
    });
    expect(legacyTeacher.teacherProfile).toBeUndefined();

    const graderTeacher = new UserModel({
      email: "grader@example.com",
      passwordHash: "hashed123",
      fullName: "Grader Teacher",
      role: "teacher",
      teacherProfile: { mode: "grader" },
    });
    await expect(graderTeacher.validate()).resolves.toBeUndefined();
    expect(graderTeacher.teacherProfile?.mode).toBe("grader");
    expect(graderTeacher.teacherProfile?.canGradeWriting).toBe(true);
    expect(graderTeacher.teacherProfile?.canGradeSpeaking).toBe(true);
    expect(graderTeacher.teacherProfile?.canGradePaidRequests).toBe(false);

    const invalidTeacher = new UserModel({
      email: "badmode@example.com",
      passwordHash: "hashed123",
      fullName: "Bad Mode",
      role: "teacher",
      teacherProfile: { mode: "reviewer" as unknown as "full" },
    });
    await expect(invalidTeacher.validate()).rejects.toThrow();
  });

  it("registers Phase 10/11 fields (googleSub, proExpiresAt, proTrialEndsAt, gradingCredits) with expected defaults and indexes", async () => {
    expect(UserModel.schema.path("googleSub")).toBeDefined();
    expect(UserModel.schema.path("proExpiresAt")).toBeDefined();
    expect(UserModel.schema.path("proTrialEndsAt")).toBeDefined();
    expect(UserModel.schema.path("gradingCredits")).toBeDefined();

    const indexes = UserModel.schema.indexes();
    const googleIdx = indexes.find(([fields]) => "googleSub" in fields);
    expect(googleIdx).toBeDefined();
    expect(googleIdx?.[0]).toEqual({ googleSub: 1 });
    expect(googleIdx?.[1]).toMatchObject({ unique: true, sparse: true });

    const doc = new UserModel({
      email: "pro@example.com",
      passwordHash: "hashed123",
      fullName: "Pro Student",
    });
    await expect(doc.validate()).resolves.toBeUndefined();
    expect(doc.gradingCredits).toBe(0);

    doc.gradingCredits = -1;
    await expect(doc.validate()).rejects.toThrow();
  });
});
