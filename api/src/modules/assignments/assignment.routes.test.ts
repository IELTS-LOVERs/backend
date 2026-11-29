import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import * as assignmentService from "./assignment.service.js";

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

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

function mockAuthUser(role: "student" | "teacher" | "admin") {
  const sessionId = "test-session-1";
  const user = {
    _id: new mongoose.Types.ObjectId(),
    email: `${role}@example.com`,
    role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockReturnValueOnce({
    select: vi.fn().mockResolvedValue(user),
  } as never);

  return { user, token: signAccessToken(user, sessionId) };
}

describe("POST /api/assignments/bulk", () => {
  const examId = new mongoose.Types.ObjectId().toString();
  const class1Id = new mongoose.Types.ObjectId().toString();
  const class2Id = new mongoose.Types.ObjectId().toString();

  it("rejects unauthenticated and student requests, and mounts /bulk before /:id", async () => {
    const unauth = await fetch(`${baseUrl}/api/assignments/bulk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ examId, classIds: [class1Id] }),
    });
    expect(unauth.status).toBe(401);

    const { token: studentToken } = mockAuthUser("student");
    const studentRes = await fetch(`${baseUrl}/api/assignments/bulk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ examId, classIds: [class1Id] }),
    });
    expect(studentRes.status).toBe(403);
  });

  it("returns 400 VALIDATION_ERROR on invalid payload and 201 on valid bulk create", async () => {
    const { token: teacherToken } = mockAuthUser("teacher");
    const badRes = await fetch(`${baseUrl}/api/assignments/bulk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ examId, classIds: [] }),
    });
    const badBody = (await badRes.json()) as {
      success: boolean;
      error: { code: string };
    };
    expect(badRes.status).toBe(400);
    expect(badBody.error.code).toBe("VALIDATION_ERROR");

    const { user: teacher, token: validTeacherToken } = mockAuthUser("teacher");
    const bulkSpy = vi.spyOn(assignmentService, "bulkCreate").mockResolvedValueOnce({
      createdCount: 2,
      assignments: [
        {
          id: new mongoose.Types.ObjectId().toString(),
          examId,
          classId: class1Id,
          studentId: null,
          deadline: null,
          status: "active",
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
        {
          id: new mongoose.Types.ObjectId().toString(),
          examId,
          classId: class2Id,
          studentId: null,
          deadline: null,
          status: "active",
          maxAttempts: 1,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
        },
      ],
    });

    const okRes = await fetch(`${baseUrl}/api/assignments/bulk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${validTeacherToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ examId, classIds: [class1Id, class2Id] }),
    });
    const okBody = (await okRes.json()) as {
      success: boolean;
      data: { createdCount: number; assignments: unknown[] };
    };

    expect(okRes.status).toBe(201);
    expect(okBody.success).toBe(true);
    expect(okBody.data.createdCount).toBe(2);
    expect(okBody.data.assignments).toHaveLength(2);
    expect(bulkSpy).toHaveBeenCalledWith(
      {
        examId,
        classIds: [class1Id, class2Id],
        maxAttempts: 1,
        shuffleQuestions: false,
        showScoreAfterSubmit: true,
      },
      teacher._id.toString(),
      "teacher"
    );
  });
});
