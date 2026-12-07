import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import * as gradingService from "./grading.service.js";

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
  const user = {
    _id: new mongoose.Types.ObjectId(),
    email: `${role}@example.com`,
    role,
    status: "active",
    tokenVersion: 0,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockReturnValueOnce({
    select: vi.fn().mockResolvedValue(user),
  } as never);

  return { user, token: signAccessToken(user) };
}

describe("GET /api/grading/pending", () => {
  it("validates query params via PendingGradingQuerySchema and forwards filters to service", async () => {
    const { token: teacherToken } = mockAuthUser("teacher");
    const invalidRes = await fetch(
      `${baseUrl}/api/grading/pending?classId=bad-id`,
      { headers: { Authorization: `Bearer ${teacherToken}` } }
    );
    const invalidBody = (await invalidRes.json()) as {
      success: boolean;
      error: { code: string };
    };
    expect(invalidRes.status).toBe(400);
    expect(invalidBody.error.code).toBe("VALIDATION_ERROR");

    const classId = new mongoose.Types.ObjectId().toString();
    const { user: teacher, token: validToken } = mockAuthUser("teacher");
    const spy = vi
      .spyOn(gradingService, "getPendingWritingSubmissions")
      .mockResolvedValueOnce({ items: [], totalPending: 0 });

    const validRes = await fetch(
      `${baseUrl}/api/grading/pending?page=2&limit=10&classId=${classId}&suspicious=true&search=Alice`,
      { headers: { Authorization: `Bearer ${validToken}` } }
    );
    const validBody = (await validRes.json()) as {
      success: boolean;
      data: unknown[];
      meta: { totalPending: number };
    };

    expect(validRes.status).toBe(200);
    expect(validBody.success).toBe(true);
    expect(validBody.meta.totalPending).toBe(0);
    expect(spy).toHaveBeenCalledWith(teacher._id.toString(), "teacher", {
      page: 2,
      limit: 10,
      classId,
      examId: undefined,
      search: "Alice",
      suspicious: "true",
    });
  });

  it("propagates teacherMode='grader' and excludeClaimed to service", async () => {
    const graderUser = {
      _id: new mongoose.Types.ObjectId(),
      email: "grader@example.com",
      role: "teacher",
      status: "active",
      tokenVersion: 0,
      teacherProfile: { mode: "grader" },
    } as unknown as IUser;

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(graderUser),
    } as never);
    const token = signAccessToken(graderUser);
    const spy = vi
      .spyOn(gradingService, "getPendingWritingSubmissions")
      .mockResolvedValueOnce({ items: [], totalPending: 0 });

    const res = await fetch(`${baseUrl}/api/grading/pending?excludeClaimed=true`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(
      graderUser._id.toString(),
      "teacher",
      expect.objectContaining({ excludeClaimed: "true" }),
      "grader"
    );
  });
});

describe("Grading Claim routes", () => {
  it("POST /api/grading/claims acquires/refreshes a claim and DELETE /api/grading/claims/:attemptId/:kind releases it", async () => {
    const { user: teacher, token } = mockAuthUser("teacher");
    const attemptId = new mongoose.Types.ObjectId().toString();
    const claimPayload = {
      claim: {
        attemptId,
        kind: "writing" as const,
        teacherId: teacher._id.toString(),
        teacherName: "Teacher A",
        claimedAt: new Date("2026-10-01T00:00:00Z"),
        expiresAt: new Date("2026-10-01T00:05:00Z"),
      },
      heldByMe: true,
    };

    const acquireSpy = vi
      .spyOn(gradingService, "acquireOrRefreshClaim")
      .mockResolvedValueOnce(claimPayload);

    const postRes = await fetch(`${baseUrl}/api/grading/claims`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ attemptId, kind: "writing" }),
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { success: boolean; data: { heldByMe: boolean } };
    expect(postBody.success).toBe(true);
    expect(postBody.data.heldByMe).toBe(true);
    expect(acquireSpy).toHaveBeenCalledWith(attemptId, "writing", {
      id: teacher._id.toString(),
      role: "teacher",
      teacherMode: undefined,
    });

    const { user: admin, token: adminToken } = mockAuthUser("admin");
    const releaseSpy = vi
      .spyOn(gradingService, "releaseClaim")
      .mockResolvedValueOnce({ released: true });

    const delRes = await fetch(`${baseUrl}/api/grading/claims/${attemptId}/writing`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { success: boolean; data: { released: boolean } };
    expect(delBody.success).toBe(true);
    expect(delBody.data).toEqual({ released: true });
    expect(releaseSpy).toHaveBeenCalledWith(attemptId, "writing", {
      id: admin._id.toString(),
      role: "admin",
    });
  });

  it("rejects student role on POST/DELETE /api/grading/claims with 403", async () => {
    const student = {
      _id: new mongoose.Types.ObjectId(),
      email: "student@example.com",
      role: "student",
      status: "active",
      tokenVersion: 0,
      activeSessionId: "sess-1",
    } as unknown as IUser;
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(student),
    } as never);
    const studentToken = signAccessToken(student, "sess-1");

    const res = await fetch(`${baseUrl}/api/grading/claims`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptId: new mongoose.Types.ObjectId().toString(),
        kind: "writing",
      }),
    });
    expect(res.status).toBe(403);
  });

  it("GET /api/attempts/:id/grading and POST /api/writing-reviews propagate teacherMode='grader' and criteriaComments", async () => {
    const graderUser = {
      _id: new mongoose.Types.ObjectId(),
      email: "grader2@example.com",
      role: "teacher",
      status: "active",
      tokenVersion: 0,
      teacherProfile: { mode: "grader" },
    } as unknown as IUser;
    const attemptId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(graderUser),
    } as never);
    const token = signAccessToken(graderUser);

    const getSpy = vi.spyOn(gradingService, "getAttemptForGrading").mockResolvedValueOnce({
      attemptId,
      student: { id: new mongoose.Types.ObjectId().toString(), fullName: "Student" },
      writingTasks: [],
      claim: null,
      existingReview: null,
    });

    const getRes = await fetch(`${baseUrl}/api/attempts/${attemptId}/grading`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    expect(getSpy).toHaveBeenCalledWith(
      attemptId,
      graderUser._id.toString(),
      "teacher",
      "grader"
    );

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(graderUser),
    } as never);
    const gradeSpy = vi.spyOn(gradingService, "gradeWriting").mockResolvedValueOnce({
      id: new mongoose.Types.ObjectId().toString(),
      attemptId,
      task1Score: 6.5,
      overallWritingScore: 6.5,
      attemptOverallBand: 6.5,
      nextPendingAttemptId: null,
    });

    const postRes = await fetch(`${baseUrl}/api/writing-reviews`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptId,
        task1: {
          score: 6.5,
          criteriaComments: { ta: "Good overview" },
        },
      }),
    });
    expect(postRes.status).toBe(201);
    expect(gradeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId,
        task1: { score: 6.5, criteriaComments: { ta: "Good overview" } },
      }),
      graderUser._id.toString(),
      "teacher",
      "grader"
    );
  });
});
