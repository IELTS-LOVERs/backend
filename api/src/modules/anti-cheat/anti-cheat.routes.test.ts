import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import * as antiCheatService from "./anti-cheat.service.js";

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

describe("anti-cheat & attempt event routes (BE-LOW-02)", () => {
  const attemptId = new mongoose.Types.ObjectId().toString();

  it("no longer mounts duplicate GET /api/anti-cheat/events/:attemptId", async () => {
    const response = await fetch(`${baseUrl}/api/anti-cheat/events/${attemptId}`);
    const body = (await response.json()) as {
      success: boolean;
      error: { code: string };
    };

    expect(response.status).toBe(404);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("keeps GET /api/attempts/:id/events mounted and passes req.params.id", async () => {
    const unauthRes = await fetch(`${baseUrl}/api/attempts/${attemptId}/events`);
    expect(unauthRes.status).toBe(401);

    const teacher = {
      _id: new mongoose.Types.ObjectId(),
      email: "teacher@example.com",
      role: "teacher",
      status: "active",
      tokenVersion: 0,
    } as unknown as IUser;

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(teacher),
    } as never);

    const getAttemptEventsSpy = vi
      .spyOn(antiCheatService, "getAttemptEvents")
      .mockResolvedValueOnce({
        attemptId,
        suspicious: false,
        summary: {
          totalEvents: 0,
          tabSwitchOrBlur: 0,
          fullscreenExit: 0,
          paste: 0,
          copy: 0,
          cut: 0,
          reload: 0,
          contextMenu: 0,
          interruption: 0,
          suspicious: false,
        },
        events: [],
      });

    const token = signAccessToken(teacher);
    const authRes = await fetch(`${baseUrl}/api/attempts/${attemptId}/events`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await authRes.json()) as {
      success: boolean;
      data: { attemptId: string };
    };

    expect(authRes.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.attemptId).toBe(attemptId);
    expect(getAttemptEventsSpy).toHaveBeenCalledWith(attemptId, {
      id: teacher._id.toString(),
      role: "teacher",
      email: "teacher@example.com",
      accountTier: "free",
    });
  });
});
