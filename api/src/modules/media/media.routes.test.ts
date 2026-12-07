import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { minioPresignClient } from "../../config/minio.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { MediaModel } from "./media.model.js";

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

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  id: mongoose.Types.ObjectId = new mongoose.Types.ObjectId()
) {
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: "free",
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => ({
    select: vi.fn().mockImplementation(() => {
      const res = Promise.resolve(user) as Promise<IUser> & {
        lean: () => Promise<IUser>;
      };
      res.lean = vi.fn().mockResolvedValue(user);
      return res;
    }),
  })) as never);

  return { user, token: signAccessToken(user, sessionId) };
}

describe("media routes RBAC & validation", () => {
  beforeEach(() => {
    invalidateAuthUserCache();
  });

  afterEach(() => {
    invalidateAuthUserCache();
    vi.restoreAllMocks();
  });

  it("rejects student on POST /api/media/presign, GET /api/media, and DELETE /api/media/:id with 403", async () => {
    const { token: studentToken } = mockAuthUser("student");

    const presignRes = await fetch(`${baseUrl}/api/media/presign`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "test.pdf",
        mimeType: "application/pdf",
        type: "document",
        size: 1024,
      }),
    });
    expect(presignRes.status).toBe(403);

    const listRes = await fetch(`${baseUrl}/api/media`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(listRes.status).toBe(403);

    const delRes = await fetch(`${baseUrl}/api/media/${new mongoose.Types.ObjectId().toString()}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(delRes.status).toBe(403);
  });

  it("rejects docx > 20MB on POST /api/media/presign with 400 VALIDATION_ERROR and allows teacher within cap", async () => {
    const { token: teacherToken } = mockAuthUser("teacher");

    const oversizedRes = await fetch(`${baseUrl}/api/media/presign`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "huge.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        type: "document",
        size: 20 * 1024 * 1024 + 1,
      }),
    });
    expect(oversizedRes.status).toBe(400);
    const errBody = (await oversizedRes.json()) as { error: { code: string } };
    expect(errBody.error.code).toBe("VALIDATION_ERROR");

    vi.spyOn(MediaModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(minioPresignClient, "presignedPutObject").mockResolvedValueOnce(
      "https://minio.example.com/put-signed"
    );
    vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValueOnce(
      "https://minio.example.com/get-signed"
    );

    const okRes = await fetch(`${baseUrl}/api/media/presign`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "valid.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        type: "document",
        size: 4096,
      }),
    });
    expect(okRes.status).toBe(200);
  });
});
