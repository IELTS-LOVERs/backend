import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import * as dashboardService from "./dashboard.service.js";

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

describe("dashboard additive routes (materials-summary & admin)", () => {
  it("enforces RBAC on GET /api/dashboard/materials-summary", async () => {
    const unauth = await fetch(`${baseUrl}/api/dashboard/materials-summary`);
    expect(unauth.status).toBe(401);

    const { token: studentToken } = mockAuthUser("student");
    const studentRes = await fetch(`${baseUrl}/api/dashboard/materials-summary`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(studentRes.status).toBe(403);

    const { user: teacher, token: teacherToken } = mockAuthUser("teacher");
    const spy = vi
      .spyOn(dashboardService, "getMaterialsSummary")
      .mockResolvedValueOnce({
        examsCount: 3,
        practicesCount: 5,
        questionsCount: 12,
        collectionsCount: 2,
        mediaCount: 4,
      });

    const teacherRes = await fetch(`${baseUrl}/api/dashboard/materials-summary`, {
      headers: { Authorization: `Bearer ${teacherToken}` },
    });
    const body = (await teacherRes.json()) as {
      success: boolean;
      data: { examsCount: number };
    };

    expect(teacherRes.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.examsCount).toBe(3);
    expect(spy).toHaveBeenCalledWith(teacher._id.toString(), "teacher");
  });

  it("restricts GET /api/dashboard/admin strictly to admin role", async () => {
    const { token: studentToken } = mockAuthUser("student");
    const studentRes = await fetch(`${baseUrl}/api/dashboard/admin`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(studentRes.status).toBe(403);

    const { token: teacherToken } = mockAuthUser("teacher");
    const teacherRes = await fetch(`${baseUrl}/api/dashboard/admin`, {
      headers: { Authorization: `Bearer ${teacherToken}` },
    });
    expect(teacherRes.status).toBe(403);

    const { user: admin, token: adminToken } = mockAuthUser("admin");
    const spy = vi
      .spyOn(dashboardService, "getAdminDashboard")
      .mockResolvedValueOnce({
        totalClasses: 2,
        totalStudents: 25,
        pendingGradingCount: 1,
        averageScore: 6.5,
        recentSubmissions: [],
        totalUsers: 40,
        pendingUsersCount: 3,
        activeUsersCount: 35,
        teachersCount: 5,
        studentsCount: 34,
        suspiciousAttemptsCount: 2,
      });

    const adminRes = await fetch(`${baseUrl}/api/dashboard/admin`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const body = (await adminRes.json()) as {
      success: boolean;
      data: { totalUsers: number; pendingUsersCount: number };
    };

    expect(adminRes.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.totalUsers).toBe(40);
    expect(body.data.pendingUsersCount).toBe(3);
    expect(spy).toHaveBeenCalledWith(admin._id.toString());
  });
});
