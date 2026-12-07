import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../errors/AppError.js";
import { AssignmentModel } from "../../modules/assignments/assignment.model.js";
import { ClassModel } from "../../modules/classes/class.model.js";
import * as graderScopeUtil from "./grader-scope.util.js";
import {
  assertTeacherCanManageStudent,
  canStaffViewStudent,
  getTeacherStudentScope,
} from "./student-access.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("student-access", () => {
  const teacherA = new mongoose.Types.ObjectId().toString();
  const teacherB = new mongoose.Types.ObjectId().toString();
  const studentId = new mongoose.Types.ObjectId().toString();

  describe("canStaffViewStudent", () => {
    it("allows admin for valid ObjectId and rejects invalid ObjectId", async () => {
      expect(await canStaffViewStudent({ id: "admin", role: "admin" }, studentId)).toBe(true);
      expect(await canStaffViewStudent({ id: "admin", role: "admin" }, "bad-id")).toBe(false);
    });

    it("checks ClassModel and AssignmentModel for teacher", async () => {
      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });
      vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);
      expect(await canStaffViewStudent({ id: teacherA, role: "teacher" }, studentId)).toBe(true);

      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);
      expect(await canStaffViewStudent({ id: teacherB, role: "teacher" }, studentId)).toBe(false);
    });

    it("uses resolveGraderScope for teacherMode='grader'", async () => {
      const inScopeId = new mongoose.Types.ObjectId();
      const outScopeId = new mongoose.Types.ObjectId();
      const scopeSpy = vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
        mode: "grader",
        studentIds: [inScopeId],
        classIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
        canGradePaidRequests: false,
      });

      expect(
        await canStaffViewStudent(
          { id: teacherA, role: "teacher", teacherMode: "grader" },
          inScopeId.toString()
        )
      ).toBe(true);
      expect(
        await canStaffViewStudent(
          { id: teacherA, role: "teacher", teacherMode: "grader" },
          outScopeId.toString()
        )
      ).toBe(false);
      expect(scopeSpy).toHaveBeenCalledWith(teacherA);
    });
  });

  describe("getTeacherStudentScope", () => {
    it("collects teacher's class/assignment students and foreign exclusions", async () => {
      const classId = new mongoose.Types.ObjectId();
      const s1 = new mongoose.Types.ObjectId();
      const s2 = new mongoose.Types.ObjectId();
      const s3 = new mongoose.Types.ObjectId();

      vi.spyOn(ClassModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            { _id: classId, code: "MINE1", students: [s1] },
          ]),
        }),
      } as never);
      vi.spyOn(AssignmentModel, "distinct")
        .mockResolvedValueOnce([s2] as never)
        .mockResolvedValueOnce([s3] as never);
      vi.spyOn(ClassModel, "distinct")
        .mockResolvedValueOnce([s1, s3] as never)
        .mockResolvedValueOnce(["OTHER1"] as never);

      const scope = await getTeacherStudentScope(teacherA);
      expect(scope.ownedClassCodes).toEqual(["MINE1"]);
      expect(scope.myStudentIds.map((id) => id.toString())).toEqual([
        s1.toString(),
        s2.toString(),
      ]);
      expect(scope.foreignClassCodes).toEqual(["OTHER1"]);
      expect(scope.foreignAssignedStudentIds.map((id) => id.toString())).toEqual([
        s3.toString(),
      ]);
    });

    it("returns grader scope without foreign/unassigned exposure when teacherMode='grader'", async () => {
      const classId = new mongoose.Types.ObjectId();
      const s1 = new mongoose.Types.ObjectId();
      vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
        mode: "grader",
        studentIds: [s1],
        classIds: [classId],
        canGradeWriting: true,
        canGradeSpeaking: true,
        canGradePaidRequests: false,
      });

      const scope = await getTeacherStudentScope(teacherA, "grader");
      expect(scope.ownedClassIds.map(String)).toEqual([classId.toString()]);
      expect(scope.myStudentIds.map(String)).toEqual([s1.toString()]);
      expect(scope.ownedClassCodes).toEqual([]);
      expect(scope.allEnrolledStudentIds).toEqual([]);
      expect(scope.foreignAssignedStudentIds).toEqual([]);
      expect(scope.foreignClassCodes).toEqual([]);
    });
  });

  describe("assertTeacherCanManageStudent", () => {
    it("allows teacher when student has pendingClassCode for teacher's class and allowUnassigned=true", async () => {
      vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        teacherId: new mongoose.Types.ObjectId(teacherA),
      } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValue(null);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null);

      await expect(
        assertTeacherCanManageStudent(
          { id: teacherA, role: "teacher" },
          { _id: studentId, role: "student", pendingClassCode: "MINE1" },
          { allowUnassigned: true }
        )
      ).resolves.toBeUndefined();
    });

    it("forbids teacher when pendingClassCode belongs to another teacher", async () => {
      vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        teacherId: new mongoose.Types.ObjectId(teacherB),
      } as never);

      await expect(
        assertTeacherCanManageStudent(
          { id: teacherA, role: "teacher" },
          { _id: studentId, role: "student", pendingClassCode: "OTHER1" },
          { allowUnassigned: true }
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it("forbids teacher from managing unassigned student when allowUnassigned=false", async () => {
      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);

      await expect(
        assertTeacherCanManageStudent(
          { id: teacherA, role: "teacher" },
          { _id: studentId, role: "student" },
          { allowUnassigned: false }
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it("forbids deletion when forbidSharedClass=true and student is also in another teacher's class", async () => {
      vi.spyOn(ClassModel, "exists")
        .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }) // canStaffViewStudent
        .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }); // inOtherClass
      vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null);

      await expect(
        assertTeacherCanManageStudent(
          { id: teacherA, role: "teacher" },
          { _id: studentId, role: "student" },
          { allowUnassigned: false, forbidSharedClass: true }
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it("forbids deletion when forbidSharedClass=true and another teacher has a direct assignment for the student", async () => {
      vi.spyOn(ClassModel, "exists")
        .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }) // canStaffViewStudent
        .mockResolvedValueOnce(null); // not in other teacher's class
      vi.spyOn(AssignmentModel, "exists")
        .mockResolvedValueOnce(null) // canStaffViewStudent
        .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }); // foreign direct assignment

      await expect(
        assertTeacherCanManageStudent(
          { id: teacherA, role: "teacher" },
          { _id: studentId, role: "student" },
          { allowUnassigned: false, forbidSharedClass: true }
        )
      ).rejects.toThrow(ForbiddenError);
    });
  });
});
