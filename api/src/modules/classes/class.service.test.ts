import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { UserModel } from "../users/user.model.js";
import { ClassModel } from "./class.model.js";
import {
  addStudentByEmail,
  assertOwnership,
  createClass,
  createRandomClassCode,
  deleteClass,
  getClassesByUser,
  getClassDetail,
  isMember,
  joinClass,
  leaveClass,
  removeStudent,
  updateClass,
} from "./class.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("serializes the learner roster with member names and only the viewer's target", async () => {
  const id = new mongoose.Types.ObjectId();
  const peerId = new mongoose.Types.ObjectId();
  const cls = {
    _id: new mongoose.Types.ObjectId(),
    students: [
      { _id: id, fullName: "Lan", targetBand: 7, email: "lan@example.test" },
      { _id: peerId, fullName: "Mai", targetBand: 8, email: "mai@example.test" },
    ],
  };
  vi.spyOn(ClassModel, "findById").mockReturnValue({
    populate: () => ({ populate: async () => cls }),
  } as never);

  const detail = await getClassDetail(cls._id.toString(), id.toString(), "student");

  expect(detail.students).toEqual([
    { id: id.toString(), fullName: "Lan", targetBand: 7 },
    { id: peerId.toString(), fullName: "Mai", targetBand: null },
  ]);
});

describe("createRandomClassCode", () => {
  it("generates a 6 character uppercase alphanumeric code", () => {
    const code = createRandomClassCode();

    expect(code).toHaveLength(6);
    expect(code).toMatch(/^[A-Z0-9]{6}$/);
  });

  it("excludes visually confusing characters", () => {
    for (let i = 0; i < 200; i += 1) {
      expect(createRandomClassCode()).not.toMatch(/[0O1IL]/);
    }
  });
});

describe("assertOwnership", () => {
  it("allows admin to access any class", () => {
    const cls = { teacherId: "teacher-123" as unknown as mongoose.Types.ObjectId };
    expect(() => assertOwnership(cls, "admin-999", "admin")).not.toThrow();
  });

  it("allows the owner teacher to access their class", () => {
    const cls = { teacherId: "teacher-123" as unknown as mongoose.Types.ObjectId };
    expect(() => assertOwnership(cls, "teacher-123", "teacher")).not.toThrow();
  });

  it("throws ForbiddenError for a non-owner teacher", () => {
    const cls = { teacherId: "teacher-123" as unknown as mongoose.Types.ObjectId };
    expect(() => assertOwnership(cls, "teacher-456", "teacher")).toThrow();
  });
});

describe("isMember", () => {
  it("returns true when student id is in class students array", () => {
    const cls = { students: ["student-1", "student-2"] as unknown as mongoose.Types.ObjectId[] };
    expect(isMember(cls, "student-1")).toBe(true);
  });

  it("returns false when student id is not in class students array", () => {
    const cls = { students: ["student-1", "student-2"] as unknown as mongoose.Types.ObjectId[] };
    expect(isMember(cls, "student-3")).toBe(false);
  });
});

describe("updateClass", () => {
  const classId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();

  function buildClassDoc() {
    return {
      _id: classId,
      name: "Old Name",
      code: "ABC123",
      description: undefined as string | undefined,
      teacherId,
      students: [] as unknown[],
      save: vi.fn().mockResolvedValue(undefined),
    };
  }

  it("throws NotFoundError when the class does not exist", async () => {
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce(null as never);

    await expect(
      updateClass(classId.toString(), teacherId.toString(), "teacher", { name: "New" })
    ).rejects.toThrow(NotFoundError);
  });

  it("throws ForbiddenError for a non-owner teacher", async () => {
    const doc = buildClassDoc();
    doc.teacherId = new mongoose.Types.ObjectId() as never;
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce(doc as never);

    await expect(
      updateClass(classId.toString(), teacherId.toString(), "teacher", { name: "New" })
    ).rejects.toThrow(ForbiddenError);
  });

  it("updates the provided fields and returns the summary", async () => {
    const doc = buildClassDoc();
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce(doc as never);

    const result = await updateClass(classId.toString(), teacherId.toString(), "teacher", {
      name: "New Name",
      description: "Updated",
    });

    expect(result.name).toBe("New Name");
    expect(result.description).toBe("Updated");
    expect(result.code).toBe("ABC123");
    expect(doc.save).toHaveBeenCalledTimes(1);
  });
});

describe("deleteClass", () => {
  const classId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();

  it("throws NotFoundError when the class does not exist", async () => {
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce(null as never);

    await expect(
      deleteClass(classId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(NotFoundError);
  });

  it("throws BadRequestError when active assignments exist", async () => {
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
      _id: classId,
      teacherId,
      students: [],
    } as never);
    vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(1 as never);

    await expect(
      deleteClass(classId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(BadRequestError);
  });

  it("deletes the class when no active assignments exist", async () => {
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
      _id: classId,
      teacherId,
      students: [],
    } as never);
    vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(0 as never);
    const deleteSpy = vi
      .spyOn(ClassModel, "deleteOne")
      .mockResolvedValueOnce({ acknowledged: true, deletedCount: 1 } as never);

    const result = await deleteClass(classId.toString(), teacherId.toString(), "teacher");

    expect(result.message).toBe("Đã xóa lớp học thành công");
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });
});

describe("getClassesByUser & assignmentsCount contract", () => {
  it("returns assignmentsCount per class for teacher/admin and 0 on createClass", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const class1 = new mongoose.Types.ObjectId();
    const class2 = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockResolvedValueOnce([
        { _id: class1, name: "IELTS A", code: "AAA111", students: [], teacherId },
        { _id: class2, name: "IELTS B", code: "BBB222", students: [], teacherId },
      ]),
    } as never);
    vi.spyOn(AssignmentModel, "aggregate").mockResolvedValueOnce([
      { _id: class1, count: 3 },
    ] as never);

    const classes = await getClassesByUser(teacherId.toString(), "teacher");
    expect(classes[0].assignmentsCount).toBe(3);
    expect(classes[1].assignmentsCount).toBe(0);

    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ClassModel, "create").mockResolvedValueOnce({
      _id: class1,
      name: "New Class",
      code: "NEW123",
      students: [],
      teacherId,
    } as never);
    const created = await createClass(teacherId.toString(), { name: "New Class" });
    expect(created.assignmentsCount).toBe(0);
  });
});

describe("atomic student membership mutations (BE-MED-04)", () => {
  const classId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();

  it("joinClass uses atomic $addToSet and throws when already a member", async () => {
    vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({
      _id: classId,
      name: "IELTS 6.5",
      code: "ABC123",
    } as never);
    const updateSpy = vi
      .spyOn(ClassModel, "updateOne")
      .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 } as never);

    const res = await joinClass(studentId.toString(), "abc123");
    expect(res.classId).toBe(classId.toString());
    expect(updateSpy).toHaveBeenCalledWith(
      { _id: classId, students: { $ne: studentId } },
      { $addToSet: { students: studentId } }
    );

    vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({
      _id: classId,
      name: "IELTS 6.5",
      code: "ABC123",
    } as never);
    vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({
      matchedCount: 0,
      modifiedCount: 0,
    } as never);
    await expect(joinClass(studentId.toString(), "abc123")).rejects.toThrow(BadRequestError);
  });

  it("addStudentByEmail uses atomic $addToSet", async () => {
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
      _id: classId,
      teacherId,
    } as never);
    vi.spyOn(UserModel, "findOne").mockResolvedValueOnce({
      _id: studentId,
      email: "s@example.com",
      fullName: "Student S",
    } as never);
    const updateSpy = vi
      .spyOn(ClassModel, "updateOne")
      .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 } as never);

    const res = await addStudentByEmail(
      classId.toString(),
      teacherId.toString(),
      "teacher",
      "s@example.com"
    );
    expect(res.student.id).toBe(studentId.toString());
    expect(updateSpy).toHaveBeenCalledWith(
      { _id: classId, students: { $ne: studentId } },
      { $addToSet: { students: studentId } }
    );
  });

  it("removeStudent and leaveClass use atomic $pull and reject non-members", async () => {
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
      _id: classId,
      teacherId,
    } as never);
    const pullSpy = vi
      .spyOn(ClassModel, "updateOne")
      .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 } as never);

    await removeStudent(
      classId.toString(),
      teacherId.toString(),
      "teacher",
      studentId.toString()
    );
    expect(pullSpy).toHaveBeenCalledWith(
      { _id: classId, students: studentId },
      { $pull: { students: studentId } }
    );

    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
      _id: classId,
      teacherId,
    } as never);
    vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({
      matchedCount: 0,
      modifiedCount: 0,
    } as never);
    await expect(leaveClass(classId.toString(), studentId.toString())).rejects.toThrow(
      BadRequestError
    );
  });
});
