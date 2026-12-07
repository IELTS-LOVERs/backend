import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../errors/AppError.js";
import { AssignmentModel } from "../../modules/assignments/assignment.model.js";
import { ClassModel } from "../../modules/classes/class.model.js";
import { ExamModel } from "../../modules/exams/exam.model.js";
import * as graderScopeUtil from "./grader-scope.util.js";
import {
  assertCanGradeAttempt,
  assertTeacherCanViewAttempt,
  assertTeacherOwnsAttempt,
  canGradeAttempt,
  canTeacherGradeAttempt,
  canTeacherViewAttempt,
  getTeacherAttemptScope,
} from "./attempt-access.util.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("canTeacherGradeAttempt / assertTeacherOwnsAttempt", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const assignmentTeacherId = new mongoose.Types.ObjectId().toString();
  const strangerId = new mongoose.Types.ObjectId().toString();

  const attempt = {
    studentId: new mongoose.Types.ObjectId(),
    examId: {
      _id: new mongoose.Types.ObjectId(),
      createdBy: new mongoose.Types.ObjectId(teacherId),
    },
    assignmentId: {
      _id: new mongoose.Types.ObjectId(),
      teacherId: new mongoose.Types.ObjectId(assignmentTeacherId),
    },
  };

  it("allows admin, exam owner, and assignment owner, and denies strangers and students", () => {
    expect(canTeacherGradeAttempt({ examId: null }, strangerId, "admin")).toBe(true);
    expect(canTeacherGradeAttempt(attempt, teacherId, "teacher")).toBe(true);
    expect(canTeacherGradeAttempt(attempt, assignmentTeacherId, "teacher")).toBe(true);
    expect(canTeacherGradeAttempt(attempt, strangerId, "teacher")).toBe(false);
    expect(canTeacherGradeAttempt(attempt, teacherId, "student")).toBe(false);
    expect(() => assertTeacherOwnsAttempt(attempt, strangerId, "teacher")).toThrow(
      ForbiddenError
    );
  });
});

describe("canTeacherViewAttempt / assertTeacherCanViewAttempt", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const studentId = new mongoose.Types.ObjectId();

  it("allows a teacher whose class includes the student even when they do not own the exam", async () => {
    const existsSpy = vi
      .spyOn(ClassModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);

    const allowed = await canTeacherViewAttempt(
      {
        studentId,
        examId: { createdBy: new mongoose.Types.ObjectId() },
        assignmentId: null,
      },
      teacherId,
      "teacher"
    );

    expect(allowed).toBe(true);
    expect(existsSpy).toHaveBeenCalledTimes(1);
  });

  it("denies an unrelated teacher who neither owns exam/assignment nor teaches the student", async () => {
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      assertTeacherCanViewAttempt(
        {
          studentId,
          examId: { createdBy: new mongoose.Types.ObjectId() },
          assignmentId: null,
        },
        teacherId,
        "teacher"
      )
    ).rejects.toThrow(ForbiddenError);
  });
});

describe("getTeacherAttemptScope", () => {
  it("combines studentIds from classes, assignmentIds, and examIds into scopeOr", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const a1 = new mongoose.Types.ObjectId();
    const e1 = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: new mongoose.Types.ObjectId(), students: [s1, s2, s1] }]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: a1 }]),
      }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: e1 }]),
      }),
    } as never);

    const scope = await getTeacherAttemptScope(teacherId);
    expect(scope.studentIds.map(String)).toEqual([s1.toString(), s2.toString()]);
    expect(scope.assignmentIds.map(String)).toEqual([a1.toString()]);
    expect(scope.examIds.map(String)).toEqual([e1.toString()]);
    expect(scope.scopeOr).toHaveLength(3);
  });

  it("scopes exclusively by studentIds for teacherMode='grader'", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const s1 = new mongoose.Types.ObjectId();

    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [s1],
      classIds: [new mongoose.Types.ObjectId()],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });

    const scope = await getTeacherAttemptScope(teacherId, "grader");
    expect(scope.studentIds.map(String)).toEqual([s1.toString()]);
    expect(scope.assignmentIds).toEqual([]);
    expect(scope.examIds).toEqual([]);
    expect(scope.scopeOr).toEqual([{ studentId: { $in: [s1] } }]);
  });
});

describe("grader attempt access (canGradeAttempt / assertCanGradeAttempt / canTeacherViewAttempt)", () => {
  const graderId = new mongoose.Types.ObjectId().toString();
  const adminId = new mongoose.Types.ObjectId();
  const inScopeStudentId = new mongoose.Types.ObjectId();
  const outScopeStudentId = new mongoose.Types.ObjectId();
  const inScopeClassId = new mongoose.Types.ObjectId();

  it("allows grader to grade and view attempts in student/class scope even when exam is admin-authored", async () => {
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      studentIds: [inScopeStudentId],
      classIds: [inScopeClassId],
      canGradeWriting: true,
      canGradeSpeaking: false,
      canGradePaidRequests: false,
    });

    const practiceAttempt = {
      studentId: inScopeStudentId,
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: adminId },
      assignmentId: null,
      skills: ["writing"],
    };

    expect(
      await canGradeAttempt(practiceAttempt, {
        id: graderId,
        role: "teacher",
        teacherMode: "grader",
      })
    ).toBe(true);

    expect(
      await canTeacherViewAttempt(practiceAttempt, graderId, "teacher", "grader")
    ).toBe(true);

    const outOfScopeAttempt = {
      studentId: outScopeStudentId,
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId(graderId) },
      assignmentId: null,
      skills: ["writing"],
    };

    await expect(
      assertCanGradeAttempt(outOfScopeAttempt, {
        id: graderId,
        role: "teacher",
        teacherMode: "grader",
      })
    ).rejects.toThrow(ForbiddenError);

    expect(
      await canTeacherViewAttempt(outOfScopeAttempt, graderId, "teacher", "grader")
    ).toBe(false);
  });

  it("enforces canGradeWriting and canGradeSpeaking flags for graders", async () => {
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      studentIds: [inScopeStudentId],
      classIds: [inScopeClassId],
      canGradeWriting: false,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });

    const writingAttempt = {
      studentId: inScopeStudentId,
      examId: { createdBy: adminId },
      skills: ["writing"],
    };
    const speakingAttempt = {
      studentId: inScopeStudentId,
      examId: { createdBy: adminId },
      skills: ["speaking"],
    };

    expect(
      await canGradeAttempt(writingAttempt, {
        id: graderId,
        role: "teacher",
        teacherMode: "grader",
      })
    ).toBe(false);
    expect(
      await canGradeAttempt(speakingAttempt, {
        id: graderId,
        role: "teacher",
        teacherMode: "grader",
      })
    ).toBe(true);
  });

  it("allows full teacher and admin via canGradeAttempt without breaking ownership rules", async () => {
    const fullTeacherId = new mongoose.Types.ObjectId().toString();
    const attempt = {
      studentId: outScopeStudentId,
      examId: { createdBy: new mongoose.Types.ObjectId(fullTeacherId) },
      assignmentId: null,
    };

    expect(
      await canGradeAttempt(attempt, { id: "admin-1", role: "admin" })
    ).toBe(true);
    expect(
      await canGradeAttempt(attempt, {
        id: fullTeacherId,
        role: "teacher",
        teacherMode: "full",
      })
    ).toBe(true);
    expect(
      await canGradeAttempt(attempt, {
        id: graderId,
        role: "teacher",
        teacherMode: "full",
      })
    ).toBe(false);
    expect(
      await canGradeAttempt(attempt, {
        id: outScopeStudentId.toString(),
        role: "student",
      })
    ).toBe(false);
  });
});
