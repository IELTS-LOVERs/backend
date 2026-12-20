import type { Server } from "node:http";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { ClassModel } from "../classes/class.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { setGoogleTokenVerifierForTesting } from "./google-oauth.service.js";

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

describe("POST /api/auth/google", () => {
  const origClientId = env.GOOGLE_CLIENT_ID;
  const origApproval = env.REQUIRE_ACCOUNT_APPROVAL;

  beforeEach(() => {
    invalidateAuthUserCache();
    env.GOOGLE_CLIENT_ID = "test-google-client.apps.googleusercontent.com";
    (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL = false;
  });

  afterEach(() => {
    invalidateAuthUserCache();
    env.GOOGLE_CLIENT_ID = origClientId;
    (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL = origApproval;
    setGoogleTokenVerifierForTesting(null);
    vi.restoreAllMocks();
  });

  it("creates a new active student with random passwordHash, auto-joins pendingClassCode, and returns accessToken", async () => {
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-new-1",
      email: "newstudent@gmail.com",
      emailVerified: true,
      name: "Học Viên Google",
    }));

    const newUserId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findOne").mockResolvedValue(null);
    const createdDoc = {
      _id: newUserId,
      email: "newstudent@gmail.com",
      fullName: "Học Viên Google",
      role: "student",
      status: "active",
      accountTier: "free",
      googleSub: "google-sub-new-1",
      tokenVersion: 0,
      refreshSessions: [],
      save: vi.fn().mockResolvedValue(undefined),
    } as unknown as IUser;

    const createSpy = vi.spyOn(UserModel, "create").mockResolvedValueOnce(createdDoc as never);
    vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({ _id: classId, code: "IELTS7" } as never);
    const classUpdateSpy = vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({} as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);

    const res = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idToken: "fake-google-id-token-12345",
        pendingClassCode: "ielts7",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: {
        pendingApproval: boolean;
        accessToken: string;
        user: { email: string; hasGoogleLinked: boolean };
      };
    };
    expect(body.success).toBe(true);
    expect(body.data.pendingApproval).toBe(false);
    expect(body.data.accessToken).toBeTruthy();
    expect(body.data.user.hasGoogleLinked).toBe(true);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "newstudent@gmail.com",
        googleSub: "google-sub-new-1",
        role: "student",
        status: "active",
        passwordHash: expect.stringMatching(/^\$2[aby]\$/),
      })
    );
    expect(classUpdateSpy).toHaveBeenCalledWith(
      { _id: classId },
      { $addToSet: { students: newUserId } }
    );
  });

  it("links googleSub to existing email user and rotates activeSessionId (triggering SESSION_REPLACED on device 1)", async () => {
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-link-1",
      email: "existing@gmail.com",
      emailVerified: true,
      name: "Existing Student",
    }));

    const userId = new mongoose.Types.ObjectId();
    const existingUser = {
      _id: userId,
      email: "existing@gmail.com",
      fullName: "Existing Student",
      role: "student",
      status: "active",
      accountTier: "free",
      tokenVersion: 0,
      activeSessionId: "device-1-session-id",
      refreshSessions: [
        {
          sessionId: "device-1-session-id",
          tokenHash: "old-hash",
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
          consumedTokenHashes: [],
        },
      ],
      save: vi.fn().mockResolvedValue(undefined),
    } as unknown as IUser;

    vi.spyOn(UserModel, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingUser as never);
    const linkSpy = vi.spyOn(UserModel, "findOneAndUpdate").mockImplementationOnce((async () => {
      existingUser.googleSub = "google-sub-link-1";
      return existingUser;
    }) as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);

    const res = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "fake-google-id-token-12345" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { sessionReplaced: boolean; accessToken: string };
    };
    expect(body.data.sessionReplaced).toBe(true);
    const decoded = jwt.decode(body.data.accessToken) as { sid?: string };
    expect(decoded.sid).toBeTruthy();
    expect(decoded.sid).not.toBe("device-1-session-id");
    expect(existingUser.activeSessionId).toBe(decoded.sid);
    expect(linkSpy).toHaveBeenCalledWith(
      expect.objectContaining({ _id: userId }),
      { $set: { googleSub: "google-sub-link-1" } },
      { returnDocument: "after" }
    );
  });

  it("blocks suspended/pending accounts and creates pending account when REQUIRE_ACCOUNT_APPROVAL=true", async () => {
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-susp",
      email: "suspended@gmail.com",
      emailVerified: true,
    }));

    vi.spyOn(UserModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      email: "suspended@gmail.com",
      role: "student",
      status: "suspended",
      googleSub: "google-sub-susp",
    } as never);

    const suspRes = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "fake-google-id-token-12345" }),
    });
    expect(suspRes.status).toBe(403);
    const suspBody = (await suspRes.json()) as { error: { code: string } };
    expect(suspBody.error.code).toBe("ACCOUNT_SUSPENDED");

    (env as { REQUIRE_ACCOUNT_APPROVAL: boolean }).REQUIRE_ACCOUNT_APPROVAL = true;
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-pending-new",
      email: "pendingnew@gmail.com",
      emailVerified: true,
      name: "Pending Student",
    }));
    vi.spyOn(UserModel, "findOne").mockResolvedValue(null);
    vi.spyOn(UserModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      email: "pendingnew@gmail.com",
      fullName: "Pending Student",
      role: "student",
      status: "pending",
      accountTier: "free",
      googleSub: "google-sub-pending-new",
    } as never);

    const pendRes = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "fake-google-id-token-12345" }),
    });
    expect(pendRes.status).toBe(201);
    const pendBody = (await pendRes.json()) as {
      data: { pendingApproval: boolean; accessToken?: string };
    };
    expect(pendBody.data.pendingApproval).toBe(true);
    expect(pendBody.data.accessToken).toBeUndefined();
  });

  it("blocks a suspended account before updating its Google identity", async () => {
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-susp-link",
      email: "suspended-unlinked@gmail.com",
      emailVerified: true,
    }));

    vi.spyOn(UserModel, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        email: "suspended-unlinked@gmail.com",
        role: "student",
        status: "suspended",
        googleSub: undefined,
      } as never);
    const linkSpy = vi.spyOn(UserModel, "findOneAndUpdate");

    const res = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "fake-google-id-token-12345" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ACCOUNT_SUSPENDED");
    expect(linkSpy).not.toHaveBeenCalled();
  });

  it("blocks suspended user recovered from 11000 race on UserModel.create", async () => {
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-race-susp",
      email: "race-susp@gmail.com",
      emailVerified: true,
    }));

    vi.spyOn(UserModel, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        email: "race-susp@gmail.com",
        role: "student",
        status: "suspended",
        googleSub: "google-sub-race-susp",
      } as never);
    vi.spyOn(UserModel, "create").mockRejectedValueOnce({ code: 11000 });

    const res = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "fake-google-id-token-12345" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ACCOUNT_SUSPENDED");
  });

  it("SEC-03: returns 403 GOOGLE_ACCOUNT_MISMATCH when findOne({ email }) matches an existing user linked to a different googleSub", async () => {
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-incoming",
      email: "linked@gmail.com",
      emailVerified: true,
    }));

    vi.spyOn(UserModel, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        email: "linked@gmail.com",
        role: "student",
        status: "active",
        googleSub: "google-sub-original",
      } as never);
    const linkSpy = vi.spyOn(UserModel, "findOneAndUpdate");
    const updateSpy = vi.spyOn(UserModel, "updateOne");

    const res = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "fake-google-id-token-12345" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("GOOGLE_ACCOUNT_MISMATCH");
    expect(linkSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("SEC-03: returns 403 GOOGLE_ACCOUNT_MISMATCH on 11000 race recovery when email belongs to a different googleSub", async () => {
    setGoogleTokenVerifierForTesting(async () => ({
      sub: "google-sub-race-incoming",
      email: "race-linked@gmail.com",
      emailVerified: true,
    }));

    vi.spyOn(UserModel, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        email: "race-linked@gmail.com",
        role: "student",
        status: "active",
        googleSub: "google-sub-race-original",
      } as never);
    vi.spyOn(UserModel, "create").mockRejectedValueOnce({ code: 11000 });
    const linkSpy = vi.spyOn(UserModel, "findOneAndUpdate");

    const res = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "fake-google-id-token-12345" }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("GOOGLE_ACCOUNT_MISMATCH");
    expect(linkSpy).not.toHaveBeenCalled();
  });
});
