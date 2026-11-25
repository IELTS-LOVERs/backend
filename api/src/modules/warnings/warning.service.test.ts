import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { UserModel } from "../users/user.model.js";
import { StudentWarningModel } from "./warning.model.js";
import {
  acknowledgeWarning,
  deleteStudentWarning,
  deleteWarningsByStudent,
  getMyWarnings,
  getWarningCountsByStudent,
  issueStudentWarning,
  listStudentWarnings,
} from "./warning.service.js";

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("warning.service", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const otherTeacherId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  const classId = new mongoose.Types.ObjectId();
  const assignmentId = new mongoose.Types.ObjectId();
  const warningId = new mongoose.Types.ObjectId();

  const teacherActor = { id: teacherId.toString(), role: "teacher" };
  const otherTeacherActor = { id: otherTeacherId.toString(), role: "teacher" };
  const adminActor = { id: adminId.toString(), role: "admin" };

  describe("getWarningCountsByStudent & deleteWarningsByStudent", () => {
    it("returns empty map without querying when no valid ObjectIds are provided", async () => {
      const aggSpy = vi.spyOn(StudentWarningModel, "aggregate");
      const counts = await getWarningCountsByStudent(["invalid-id", ""]);

      expect(counts.size).toBe(0);
      expect(aggSpy).not.toHaveBeenCalled();
    });

    it("aggregates warning counts for deduplicated valid student IDs", async () => {
      const s1 = new mongoose.Types.ObjectId();
      const s2 = new mongoose.Types.ObjectId();
      vi.spyOn(StudentWarningModel, "aggregate").mockResolvedValueOnce([
        { _id: s1, count: 2 },
        { _id: s2, count: 1 },
      ] as never);

      const counts = await getWarningCountsByStudent([
        s1.toString(),
        s1.toString(),
        s2.toString(),
        "not-an-id",
      ]);

      expect(counts.get(s1.toString())).toBe(2);
      expect(counts.get(s2.toString())).toBe(1);
    });

    it("deletes all warnings belonging to a student", async () => {
      const delSpy = vi
        .spyOn(StudentWarningModel, "deleteMany")
        .mockResolvedValueOnce({ acknowledged: true, deletedCount: 3 } as never);

      await deleteWarningsByStudent(studentId);

      expect(delSpy).toHaveBeenCalledWith({ studentId });
    });
  });

  describe("issueStudentWarning", () => {
    it("throws NotFoundError when student does not exist", async () => {
      vi.spyOn(UserModel, "findById").mockResolvedValueOnce(null as never);

      await expect(
        issueStudentWarning(studentId.toString(), { reason: "Vi phạm" }, teacherActor)
      ).rejects.toThrow(NotFoundError);
    });

    it("throws BadRequestError when target user is not a student", async () => {
      vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
        _id: studentId,
        role: "teacher",
      } as never);

      await expect(
        issueStudentWarning(studentId.toString(), { reason: "Vi phạm" }, adminActor)
      ).rejects.toThrow(BadRequestError);
    });

    it("forbids cross-teacher warning issuance", async () => {
      vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
        _id: studentId,
        role: "student",
      } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

      await expect(
        issueStudentWarning(studentId.toString(), { reason: "Vi phạm" }, otherTeacherActor)
      ).rejects.toThrow(ForbiddenError);
    });

    it("validates classId format, existence, and teacher ownership", async () => {
      vi.spyOn(UserModel, "findById").mockResolvedValue({
        _id: studentId,
        role: "student",
      } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValue({ _id: classId } as never);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);

      await expect(
        issueStudentWarning(
          studentId.toString(),
          { reason: "Vi phạm", classId: "bad-id" },
          teacherActor
        )
      ).rejects.toThrow(BadRequestError);

      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce(null as never);
      await expect(
        issueStudentWarning(
          studentId.toString(),
          { reason: "Vi phạm", classId: classId.toString() },
          teacherActor
        )
      ).rejects.toThrow(NotFoundError);

      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classId,
        teacherId: otherTeacherId,
      } as never);
      await expect(
        issueStudentWarning(
          studentId.toString(),
          { reason: "Vi phạm", classId: classId.toString() },
          teacherActor
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it("validates assignmentId format, existence, and teacher ownership", async () => {
      vi.spyOn(UserModel, "findById").mockResolvedValue({
        _id: studentId,
        role: "student",
      } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValue({ _id: classId } as never);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);

      await expect(
        issueStudentWarning(
          studentId.toString(),
          { reason: "Vi phạm", assignmentId: "bad-id" },
          teacherActor
        )
      ).rejects.toThrow(BadRequestError);

      vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce(null as never);
      await expect(
        issueStudentWarning(
          studentId.toString(),
          { reason: "Vi phạm", assignmentId: assignmentId.toString() },
          teacherActor
        )
      ).rejects.toThrow(NotFoundError);

      vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
        _id: assignmentId,
        teacherId: otherTeacherId,
      } as never);
      await expect(
        issueStudentWarning(
          studentId.toString(),
          { reason: "Vi phạm", assignmentId: assignmentId.toString() },
          teacherActor
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it("allows admin to issue warning referencing any valid class/assignment and serializes issuer", async () => {
      vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
        _id: studentId,
        role: "student",
      } as never);
      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classId,
        teacherId: otherTeacherId,
      } as never);
      vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
        _id: assignmentId,
        teacherId: otherTeacherId,
      } as never);

      const createdDoc = {
        _id: warningId,
        studentId,
        issuedBy: adminId,
        classId,
        assignmentId,
        reason: "Gian lận thi",
        acknowledgedAt: null,
        createdAt: new Date("2026-11-01T00:00:00Z"),
        updatedAt: new Date("2026-11-01T00:00:00Z"),
      };
      vi.spyOn(StudentWarningModel, "create").mockResolvedValueOnce(createdDoc as never);
      vi.spyOn(StudentWarningModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          ...createdDoc,
          issuedBy: { _id: adminId, fullName: "Quản trị viên", role: "admin" },
        }),
      } as never);

      const issued = await issueStudentWarning(
        studentId.toString(),
        {
          reason: "  Gian lận thi  ",
          classId: classId.toString(),
          assignmentId: assignmentId.toString(),
        },
        adminActor
      );

      expect(issued).toMatchObject({
        id: warningId.toString(),
        studentId: studentId.toString(),
        issuedBy: adminId.toString(),
        issuedByName: "Quản trị viên",
        issuedByRole: "admin",
        classId: classId.toString(),
        assignmentId: assignmentId.toString(),
        reason: "Gian lận thi",
        acknowledgedAt: null,
      });
    });
  });

  describe("listStudentWarnings", () => {
    it("throws NotFoundError when student does not exist", async () => {
      vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null as never);

      await expect(listStudentWarnings(studentId.toString(), teacherActor)).rejects.toThrow(
        NotFoundError
      );
    });

    it("throws ForbiddenError when teacher does not manage the student", async () => {
      vi.spyOn(UserModel, "exists").mockResolvedValueOnce({ _id: studentId } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

      await expect(
        listStudentWarnings(studentId.toString(), otherTeacherActor)
      ).rejects.toThrow(ForbiddenError);
    });

    it("serializes both populated and unpopulated issuedBy references", async () => {
      vi.spyOn(UserModel, "exists").mockResolvedValueOnce({ _id: studentId } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({ _id: classId } as never);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

      const docs = [
        {
          _id: warningId,
          studentId,
          issuedBy: { _id: teacherId, fullName: "Cô Lan", role: "teacher" },
          reason: "Đi học muộn",
          acknowledgedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          _id: new mongoose.Types.ObjectId(),
          studentId,
          issuedBy: adminId,
          reason: "Nhắc nhở chung",
          acknowledgedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ];
      vi.spyOn(StudentWarningModel, "find").mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          sort: vi.fn().mockResolvedValueOnce(docs),
        }),
      } as never);

      const warnings = await listStudentWarnings(studentId.toString(), teacherActor);

      expect(warnings).toHaveLength(2);
      expect(warnings[0].issuedBy).toBe(teacherId.toString());
      expect(warnings[0].issuedByName).toBe("Cô Lan");
      expect(warnings[0].issuedByRole).toBe("teacher");
      expect(warnings[1].issuedBy).toBe(adminId.toString());
      expect(warnings[1].issuedByName).toBeNull();
      expect(warnings[1].issuedByRole).toBeNull();
    });
  });

  describe("deleteStudentWarning", () => {
    it("throws NotFoundError when warning does not exist or belongs to another student", async () => {
      vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce(null as never);
      await expect(
        deleteStudentWarning(studentId.toString(), warningId.toString(), teacherActor)
      ).rejects.toThrow(NotFoundError);

      vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce({
        _id: warningId,
        studentId: new mongoose.Types.ObjectId(),
        issuedBy: teacherId,
      } as never);
      await expect(
        deleteStudentWarning(studentId.toString(), warningId.toString(), teacherActor)
      ).rejects.toThrow(NotFoundError);
    });

    it("forbids non-issuer teacher or out-of-scope teacher, but allows admin", async () => {
      vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce({
        _id: warningId,
        studentId,
        issuedBy: teacherId,
      } as never);
      await expect(
        deleteStudentWarning(studentId.toString(), warningId.toString(), otherTeacherActor)
      ).rejects.toThrow(ForbiddenError);

      vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce({
        _id: warningId,
        studentId,
        issuedBy: teacherId,
      } as never);
      vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
      await expect(
        deleteStudentWarning(studentId.toString(), warningId.toString(), teacherActor)
      ).rejects.toThrow(ForbiddenError);

      vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce({
        _id: warningId,
        studentId,
        issuedBy: teacherId,
      } as never);
      const delSpy = vi
        .spyOn(StudentWarningModel, "findByIdAndDelete")
        .mockResolvedValueOnce({} as never);

      await deleteStudentWarning(studentId.toString(), warningId.toString(), adminActor);
      expect(delSpy).toHaveBeenCalledWith(warningId);
    });
  });

  describe("getMyWarnings & acknowledgeWarning", () => {
    it("returns sorted serialized warnings for current student", async () => {
      const sortMock = vi.fn().mockResolvedValueOnce([
        {
          _id: warningId,
          studentId,
          issuedBy: { _id: teacherId, fullName: "Cô Lan", role: "teacher" },
          reason: "Thiếu bài viết",
          acknowledgedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]);
      vi.spyOn(StudentWarningModel, "find").mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({ sort: sortMock }),
      } as never);

      const result = await getMyWarnings(studentId.toString());

      expect(sortMock).toHaveBeenCalledWith({ createdAt: -1 });
      expect(result).toHaveLength(1);
      expect(result[0].reason).toBe("Thiếu bài viết");
    });

    it("throws NotFoundError / ForbiddenError and handles idempotent acknowledgement", async () => {
      vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce(null as never);
      await expect(
        acknowledgeWarning(warningId.toString(), studentId.toString())
      ).rejects.toThrow(NotFoundError);

      vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce({
        _id: warningId,
        studentId: new mongoose.Types.ObjectId(),
      } as never);
      await expect(
        acknowledgeWarning(warningId.toString(), studentId.toString())
      ).rejects.toThrow(ForbiddenError);

      const alreadyAckedAt = new Date("2026-10-01T00:00:00Z");
      const saveSpy = vi.fn();
      const existingAckDoc = {
        _id: warningId,
        studentId,
        issuedBy: teacherId,
        reason: "Đã xác nhận",
        acknowledgedAt: alreadyAckedAt,
        createdAt: new Date(),
        updatedAt: new Date(),
        save: saveSpy,
      };
      vi.spyOn(StudentWarningModel, "findById")
        .mockResolvedValueOnce(existingAckDoc as never)
        .mockReturnValueOnce({
          populate: vi.fn().mockResolvedValueOnce(existingAckDoc),
        } as never);

      const acked = await acknowledgeWarning(warningId.toString(), studentId.toString());

      expect(saveSpy).not.toHaveBeenCalled();
      expect(acked.acknowledgedAt).toEqual(alreadyAckedAt);
    });
  });
});
