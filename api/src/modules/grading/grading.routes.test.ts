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
});
