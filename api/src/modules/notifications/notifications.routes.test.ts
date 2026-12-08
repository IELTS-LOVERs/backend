import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { InAppNotificationModel } from "./notification.model.js";
import { notificationRoutes } from "./notification.routes.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/notifications", notificationRoutes);
  testApp.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = testApp.listen(0, () => {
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

beforeEach(() => {
  invalidateAuthUserCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

function mockAuthUser(role: "student" | "teacher" | "admin" = "student") {
  const id = new mongoose.Types.ObjectId();
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}@test.com`,
    role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockReturnValue({
    select: vi.fn().mockResolvedValue(user),
  } as never);

  return { id, token: signAccessToken(user, sessionId) };
}

describe("notifications.routes", () => {
  it("requires authentication on all notification routes", async () => {
    const resList = await fetch(`${baseUrl}/api/notifications`);
    expect(resList.status).toBe(401);

    const resReadAll = await fetch(`${baseUrl}/api/notifications/read-all`, {
      method: "PATCH",
    });
    expect(resReadAll.status).toBe(401);
  });

  it("GET /api/notifications returns items and meta.unreadCount", async () => {
    const { id, token } = mockAuthUser("student");
    const notifId = new mongoose.Types.ObjectId();

    vi.spyOn(InAppNotificationModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        skip: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([
              {
                _id: notifId,
                userId: id,
                type: "assignment_new",
                title: "Bài tập mới",
                body: "Bạn có bài tập Reading mới.",
                linkUrl: "/student/assignments",
                isRead: false,
                createdAt: new Date("2026-12-08T10:00:00.000Z"),
              },
            ]),
          }),
        }),
      }),
    } as never);

    vi.spyOn(InAppNotificationModel, "countDocuments")
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2);

    const res = await fetch(`${baseUrl}/api/notifications?page=1&limit=10`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: Array<{ id: string; title: string; isRead: boolean }>;
      meta: { unreadCount: number; total: number };
    };
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.id).toBe(notifId.toString());
    expect(body.meta.unreadCount).toBe(2);
    expect(body.meta.total).toBe(1);
  });

  it("PATCH /api/notifications/:id/read marks single notification read and returns 404 when missing", async () => {
    const { token } = mockAuthUser("student");
    const notifId = new mongoose.Types.ObjectId();

    vi.spyOn(InAppNotificationModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        _id: notifId,
        type: "grading_done",
        title: "Chấm bài xong",
        body: "Đã chấm xong",
        isRead: true,
        readAt: new Date(),
        createdAt: new Date(),
      } as never)
      .mockResolvedValueOnce(null);

    const okRes = await fetch(
      `${baseUrl}/api/notifications/${notifId.toString()}/read`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      success: boolean;
      data: { isRead: boolean };
    };
    expect(okBody.data.isRead).toBe(true);

    const notFoundRes = await fetch(
      `${baseUrl}/api/notifications/${notifId.toString()}/read`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    expect(notFoundRes.status).toBe(404);
  });

  it("PATCH /api/notifications/read-all marks all notifications read before /:id/read matcher", async () => {
    const { token } = mockAuthUser("teacher");
    vi.spyOn(InAppNotificationModel, "updateMany").mockResolvedValueOnce({
      modifiedCount: 5,
    } as never);

    const res = await fetch(`${baseUrl}/api/notifications/read-all`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { updatedCount: number };
    };
    expect(body.data.updatedCount).toBe(5);
  });
});
