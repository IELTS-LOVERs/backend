import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser, type TeacherMode } from "../users/user.model.js";
import { ExamModel } from "./exam.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  opts: { id?: mongoose.Types.ObjectId; teacherMode?: TeacherMode } = {}
) {
  const id = opts.id ?? new mongoose.Types.ObjectId();
  invalidateAuthUserCache(id.toString());
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: "free",
    ...(opts.teacherMode ? { teacherProfile: { mode: opts.teacherMode } } : {}),
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => {
    const query = {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(user) as Promise<IUser> & {
          lean: () => Promise<IUser>;
        };
        res.lean = vi.fn().mockResolvedValue(user);
        return res;
      }),
    };
    return query as never;
  }) as never);

  return { id, user, token: signAccessToken(user, sessionId) };
}

function mockExamFindSelect(docs: Array<{ _id: mongoose.Types.ObjectId; createdBy: mongoose.Types.ObjectId }>) {
  const leanSpy = vi.fn().mockResolvedValue(docs);
  const selectSpy = vi.fn().mockImplementation(() => {
    const promise = Promise.resolve(docs) as Promise<typeof docs> & { lean: typeof leanSpy };
    promise.lean = leanSpy;
    return promise;
  });
  return vi.spyOn(ExamModel, "find").mockReturnValueOnce({ select: selectSpy } as never);
}

describe("PATCH /api/exams/curriculum/reorder", () => {
  it("rejects unauthenticated requests (401), students (403), and grader teachers (403 TEACHER_MODE_FORBIDDEN)", async () => {
    const examId = new mongoose.Types.ObjectId().toString();
    const payload = { items: [{ examId, orderIndex: 0 }] };

    const unauth = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(unauth.status).toBe(401);

    const student = mockAuthUser("student");
    const asStudent = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${student.token}`,
      },
      body: JSON.stringify(payload),
    });
    expect(asStudent.status).toBe(403);

    const grader = mockAuthUser("teacher", { teacherMode: "grader" });
    const asGrader = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${grader.token}`,
      },
      body: JSON.stringify(payload),
    });
    expect(asGrader.status).toBe(403);
    const graderBody = (await asGrader.json()) as { error?: { code?: string } };
    expect(graderBody.error?.code).toBe("TEACHER_MODE_FORBIDDEN");
  });

  it("validates payload (rejects empty items, negative orderIndex, invalid examId)", async () => {
    const teacher = mockAuthUser("teacher", { teacherMode: "full" });

    const emptyRes = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teacher.token}`,
      },
      body: JSON.stringify({ items: [] }),
    });
    expect(emptyRes.status).toBe(400);

    const badIdRes = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teacher.token}`,
      },
      body: JSON.stringify({ items: [{ examId: "bad-id", orderIndex: 1 }] }),
    });
    expect(badIdRes.status).toBe(400);

    const negOrderRes = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teacher.token}`,
      },
      body: JSON.stringify({
        items: [{ examId: new mongoose.Types.ObjectId().toString(), orderIndex: -1 }],
      }),
    });
    expect(negOrderRes.status).toBe(400);
  });

  it("returns 404 when any examId does not exist", async () => {
    const teacher = mockAuthUser("teacher", { teacherMode: "full" });
    const exam1 = new mongoose.Types.ObjectId();
    const missingExam = new mongoose.Types.ObjectId();

    mockExamFindSelect([{ _id: exam1, createdBy: teacher.id }]);
    const bulkSpy = vi.spyOn(ExamModel, "bulkWrite");

    const res = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teacher.token}`,
      },
      body: JSON.stringify({
        items: [
          { examId: exam1.toString(), orderIndex: 0 },
          { examId: missingExam.toString(), orderIndex: 1 },
        ],
      }),
    });

    expect(res.status).toBe(404);
    expect(bulkSpy).not.toHaveBeenCalled();
  });

  it("returns 403 FORBIDDEN when a full teacher does not own every exam", async () => {
    const teacher = mockAuthUser("teacher", { teacherMode: "full" });
    const otherTeacherId = new mongoose.Types.ObjectId();
    const exam1 = new mongoose.Types.ObjectId();
    const exam2 = new mongoose.Types.ObjectId();

    mockExamFindSelect([
      { _id: exam1, createdBy: teacher.id },
      { _id: exam2, createdBy: otherTeacherId },
    ]);
    const bulkSpy = vi.spyOn(ExamModel, "bulkWrite");

    const res = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teacher.token}`,
      },
      body: JSON.stringify({
        items: [
          { examId: exam1.toString(), orderIndex: 0 },
          { examId: exam2.toString(), orderIndex: 1 },
        ],
      }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("FORBIDDEN");
    expect(bulkSpy).not.toHaveBeenCalled();
  });

  it("updates curriculum.orderIndex and optional curriculum.collectionName via bulkWrite for owner teacher and admin", async () => {
    const teacher = mockAuthUser("teacher", { teacherMode: "full" });
    const exam1 = new mongoose.Types.ObjectId();
    const exam2 = new mongoose.Types.ObjectId();

    mockExamFindSelect([
      { _id: exam1, createdBy: teacher.id },
      { _id: exam2, createdBy: teacher.id },
    ]);
    const bulkSpy = vi.spyOn(ExamModel, "bulkWrite").mockResolvedValue({
      matchedCount: 2,
      modifiedCount: 2,
    } as never);

    const res = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${teacher.token}`,
      },
      body: JSON.stringify({
        items: [
          { examId: exam1.toString(), orderIndex: 2, collectionName: "Writing Task 1" },
          { examId: exam2.toString(), orderIndex: 0 },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { updated: number } };
    expect(body.success).toBe(true);
    expect(body.data.updated).toBe(2);
    expect(bulkSpy).toHaveBeenCalledTimes(1);

    const ops = bulkSpy.mock.calls[0]?.[0] as Array<{
      updateOne: { filter: { _id: mongoose.Types.ObjectId }; update: { $set: Record<string, unknown> } };
    }>;
    expect(ops).toHaveLength(2);
    expect(ops[0].updateOne.filter._id.toString()).toBe(exam1.toString());
    expect(ops[0].updateOne.update.$set).toEqual({
      "curriculum.orderIndex": 2,
      "curriculum.collectionName": "Writing Task 1",
    });
    expect(ops[1].updateOne.filter._id.toString()).toBe(exam2.toString());
    expect(ops[1].updateOne.update.$set).toEqual({
      "curriculum.orderIndex": 0,
    });

    // Admin can reorder exams owned by other teachers
    const admin = mockAuthUser("admin");
    const otherTeacherId = new mongoose.Types.ObjectId();
    mockExamFindSelect([{ _id: exam1, createdBy: otherTeacherId }]);

    const adminRes = await fetch(`${baseUrl}/api/exams/curriculum/reorder`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({
        items: [{ examId: exam1.toString(), orderIndex: 5 }],
      }),
    });
    expect(adminRes.status).toBe(200);
  });
});
