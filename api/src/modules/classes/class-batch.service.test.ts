import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClassModel } from "./class.model.js";
import { batchAddStudents } from "./class.service.js";
import { UserModel } from "../users/user.model.js";

describe("batchAddStudents", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds unique new students via studentIds + emails while reporting already enrolled and missing emails", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const existingId = new mongoose.Types.ObjectId();
    const newId1 = new mongoose.Types.ObjectId();
    const newId2 = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
      _id: classId,
      teacherId,
      students: [existingId],
    } as never);

    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: existingId, email: "old@test.com", fullName: "Old Student" },
          { _id: newId1, email: "pick@test.com", fullName: "Picked Student" },
          { _id: newId2, email: "mail@test.com", fullName: "Email Student" },
        ]),
      }),
    } as never);

    const updateOneSpy = vi
      .spyOn(ClassModel, "updateOne")
      .mockResolvedValueOnce({ acknowledged: true, modifiedCount: 1 } as never);

    const result = await batchAddStudents(
      classId.toString(),
      teacherId.toString(),
      "teacher",
      {
        studentIds: [existingId.toString(), newId1.toString()],
        emails: ["mail@test.com", "missing@test.com"],
      }
    );

    expect(updateOneSpy).toHaveBeenCalledWith(
      { _id: classId },
      { $addToSet: { students: { $each: [newId1, newId2] } } }
    );
    expect(result.addedCount).toBe(2);
    expect(result.alreadyEnrolledCount).toBe(1);
    expect(result.notFoundEmails).toEqual(["missing@test.com"]);
    expect(result.addedStudents.map((s) => s.id)).toEqual([
      newId1.toString(),
      newId2.toString(),
    ]);
  });
});
