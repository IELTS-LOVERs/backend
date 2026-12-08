import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { env } from "../../config/env.js";
import jwt from "jsonwebtoken";
import { UserModel, type IUser } from "../../modules/users/user.model.js";
import { signAccessToken, signRefreshToken } from "../../modules/auth/auth.service.js";
import { authenticate, optionalAuthenticate, AUTH_USER_CACHE_MAX_SIZE, getAuthUserCacheSize, invalidateAuthUserCache } from "./auth.middleware.js";
import type { AppError } from "../errors/AppError.js";

const SID = "session-0001";

afterEach(() => {
  invalidateAuthUserCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeUser(overrides: Partial<IUser> = {}): IUser {
  return {
    _id: new mongoose.Types.ObjectId(),
    email: "student@example.com",
    role: "student",
    status: "active",
    tokenVersion: 0,
    ...overrides,
  } as unknown as IUser;
}

function run(token: string) {
  const req = { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
  const res = {} as Response;
  const next = vi.fn() as unknown as NextFunction;
  return { req, res, next };
}

describe("authenticate (FIX-05 / FIX-20)", () => {
  it("accepts a valid access token and takes the role from the DB", async () => {
    const user = makeUser({ role: "teacher" });
    const selectMock = vi.fn().mockResolvedValue(user);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: selectMock,
    } as never);

    const { req, res, next } = run(signAccessToken(user));
    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(selectMock).toHaveBeenCalledWith(
      "status accountTier proExpiresAt proTrialEndsAt gradingCredits tokenVersion role email activeSessionId teacherProfile"
    );
    expect(req.user).toEqual({
      id: user._id.toString(),
      role: "teacher",
      email: "student@example.com",
      accountTier: "free",
    });
  });

  it("attaches proExpiresAt, proTrialEndsAt, and gradingCredits to req.user", async () => {
    const proExpiresAt = new Date("2027-01-01T00:00:00.000Z");
    const proTrialEndsAt = new Date("2026-12-20T00:00:00.000Z");
    const user = makeUser({
      role: "student",
      accountTier: "premium",
      proExpiresAt,
      proTrialEndsAt,
      gradingCredits: 4,
      activeSessionId: SID,
    } as Partial<IUser>);

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(signAccessToken(user, SID));
    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.user).toMatchObject({
      accountTier: "premium",
      proExpiresAt,
      proTrialEndsAt,
      gradingCredits: 4,
    });
  });

  it("hydrates teacherMode='grader' and explicit 'full' from DB even when JWT tm='full' and omits teacherMode for non-teachers", async () => {
    const teacher = makeUser({
      role: "teacher",
      teacherProfile: { mode: "grader" } as IUser["teacherProfile"],
    });
    const staleFullToken = signAccessToken(makeUser({ _id: teacher._id, role: "teacher" }));
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(teacher),
    } as never);

    const teacherRun = run(staleFullToken);
    await authenticate(teacherRun.req, teacherRun.res, teacherRun.next);
    expect(teacherRun.next).toHaveBeenCalledWith();
    expect(teacherRun.req.user?.teacherMode).toBe("grader");

    const explicitFullTeacher = makeUser({
      role: "teacher",
      teacherProfile: { mode: "full" } as IUser["teacherProfile"],
    });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(explicitFullTeacher),
    } as never);
    const fullRun = run(signAccessToken(explicitFullTeacher));
    await authenticate(fullRun.req, fullRun.res, fullRun.next);
    expect(fullRun.req.user?.teacherMode).toBe("full");

    const student = makeUser({ role: "student", activeSessionId: SID });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(student),
    } as never);
    const studentRun = run(signAccessToken(student, SID));
    await authenticate(studentRun.req, studentRun.res, studentRun.next);
    expect(studentRun.req.user?.teacherMode).toBeUndefined();
  });

  it("rejects a refresh token used as an access token", async () => {
    const user = makeUser();
    const { req, res, next } = run(signRefreshToken(user));
    await authenticate(req, res, next);

    const error = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as AppError;
    expect(error.errorCode).toBe("UNAUTHORIZED");
  });

  it("rejects when the tokenVersion no longer matches (revoked session)", async () => {
    const user = makeUser({ tokenVersion: 0 });
    const token = signAccessToken(user);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(makeUser({ tokenVersion: 3 })),
    } as never);

    const { req, res, next } = run(token);
    await authenticate(req, res, next);

    const error = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as AppError;
    expect(error.errorCode).toBe("TOKEN_REVOKED");
  });

  it("rejects a suspended user", async () => {
    const user = makeUser({ status: "suspended" });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(signAccessToken(user));
    await authenticate(req, res, next);

    const error = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as AppError;
    expect(error.statusCode).toBe(401);
  });

  it("accepts a legacy token without a `type` claim for multi-session roles", async () => {
    const user = makeUser({ role: "teacher" });
    const legacyToken = jwt.sign(
      { sub: user._id.toString(), role: "teacher", email: user.email, tokenVersion: 0 },
      env.JWT_ACCESS_SECRET,
      { expiresIn: "1h" }
    );
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(legacyToken);
    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
  });

  it("accepts a student token whose sid matches the active session", async () => {
    const user = makeUser({ activeSessionId: SID });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(signAccessToken(user, SID));
    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
  });

  it("asks a student token without sid to refresh (legacy upgrade)", async () => {
    const user = makeUser({ activeSessionId: SID });
    const legacyToken = jwt.sign(
      {
        sub: user._id.toString(),
        role: "student",
        email: user.email,
        tokenVersion: 0,
        type: "access",
      },
      env.JWT_ACCESS_SECRET,
      { expiresIn: "1h" }
    );
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(legacyToken);
    await authenticate(req, res, next);

    const error = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as AppError;
    expect(error.errorCode).toBe("SESSION_REQUIRED");
  });

  it("rejects a student token from an older device with SESSION_REPLACED", async () => {
    const user = makeUser({ activeSessionId: "new-session" });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(signAccessToken(user, "old-session"));
    await authenticate(req, res, next);

    const error = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as AppError;
    expect(error.errorCode).toBe("SESSION_REPLACED");
    expect(error.statusCode).toBe(401);
  });

  it("rejects an old-session teacher token carrying tm='grader' or tm='full' with SESSION_REPLACED when SINGLE_DEVICE_ROLES includes teacher", async () => {
    const originalSingleDeviceRoles = [...env.SINGLE_DEVICE_ROLES];
    (env as { SINGLE_DEVICE_ROLES: Array<"student" | "teacher" | "admin"> }).SINGLE_DEVICE_ROLES = [
      "student",
      "teacher",
    ];
    try {
      for (const mode of ["grader", "full"] as const) {
        invalidateAuthUserCache();
        const teacher = makeUser({
          role: "teacher",
          activeSessionId: "new-teacher-session",
          teacherProfile: { mode } as IUser["teacherProfile"],
        });
        vi.spyOn(UserModel, "findById").mockReturnValueOnce({
          select: vi.fn().mockResolvedValue(teacher),
        } as never);

        const token = signAccessToken(teacher, "old-teacher-session");
        const decoded = jwt.decode(token) as { tm?: string; sid?: string };
        expect(decoded.tm).toBe(mode);

        const { req, res, next } = run(token);
        await authenticate(req, res, next);

        const error = (next as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as AppError;
        expect(error.errorCode).toBe("SESSION_REPLACED");
        expect(error.statusCode).toBe(401);
      }
    } finally {
      (env as { SINGLE_DEVICE_ROLES: Array<"student" | "teacher" | "admin"> }).SINGLE_DEVICE_ROLES =
        originalSingleDeviceRoles;
    }
  });

  it("rejects a malformed Authorization header before hitting the DB", async () => {
    const req = { headers: {} } as unknown as Request;
    const res = {} as Response;
    const next = vi.fn() as unknown as NextFunction;

    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }));
  });
});

describe("authenticate authUserCache (BE-MED-06)", () => {
  it("serves cached user within 15s TTL and re-fetches after TTL expires or invalidated", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));

    const user = makeUser({ role: "teacher" });
    const token = signAccessToken(user);
    const selectMock = vi.fn().mockResolvedValue(user);
    const findSpy = vi.spyOn(UserModel, "findById").mockReturnValue({
      select: selectMock,
    } as never);

    const first = run(token);
    await authenticate(first.req, first.res, first.next);
    expect(findSpy).toHaveBeenCalledTimes(1);

    const second = run(token);
    await authenticate(second.req, second.res, second.next);
    expect(findSpy).toHaveBeenCalledTimes(1);

    invalidateAuthUserCache(user._id.toString());
    const third = run(token);
    await authenticate(third.req, third.res, third.next);
    expect(findSpy).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(15_001);
    const fourth = run(token);
    await authenticate(fourth.req, fourth.res, fourth.next);
    expect(findSpy).toHaveBeenCalledTimes(3);
  });

  it("refreshes req.user.teacherMode from full to grader immediately after invalidateAuthUserCache", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const fullTeacher = makeUser({
      _id: teacherId,
      role: "teacher",
      teacherProfile: { mode: "full" } as IUser["teacherProfile"],
    });
    const graderTeacher = makeUser({
      _id: teacherId,
      role: "teacher",
      teacherProfile: { mode: "grader" } as IUser["teacherProfile"],
    });
    const token = signAccessToken(fullTeacher);

    const selectMock = vi
      .fn()
      .mockResolvedValueOnce(fullTeacher)
      .mockResolvedValueOnce(graderTeacher);
    const findSpy = vi.spyOn(UserModel, "findById").mockReturnValue({
      select: selectMock,
    } as never);

    const first = run(token);
    await authenticate(first.req, first.res, first.next);
    expect(first.req.user?.teacherMode).toBe("full");

    // Still cached -> remains "full" until invalidated
    const cachedHit = run(token);
    await authenticate(cachedHit.req, cachedHit.res, cachedHit.next);
    expect(cachedHit.req.user?.teacherMode).toBe("full");
    expect(findSpy).toHaveBeenCalledTimes(1);

    invalidateAuthUserCache(teacherId.toString());
    const afterInvalidate = run(token);
    await authenticate(afterInvalidate.req, afterInvalidate.res, afterInvalidate.next);
    expect(findSpy).toHaveBeenCalledTimes(2);
    expect(afterInvalidate.req.user?.teacherMode).toBe("grader");
  });

  it("evicts oldest LRU user when capacity reaches AUTH_USER_CACHE_MAX_SIZE", async () => {
    const users = Array.from({ length: AUTH_USER_CACHE_MAX_SIZE + 1 }, (_, index) =>
      makeUser({
        _id: new mongoose.Types.ObjectId(),
        email: `teacher${index}@example.com`,
        role: "teacher",
      })
    );
    const byId = new Map(users.map((u) => [u._id.toString(), u]));
    vi.spyOn(jwt, "verify").mockImplementation((token) => ({
      sub: String(token),
      role: "teacher",
      email: "teacher@example.com",
      tokenVersion: 0,
      type: "access",
    }) as never);
    const findSpy = vi.spyOn(UserModel, "findById").mockImplementation((id) => ({
      select: vi.fn().mockResolvedValue(byId.get(String(id)) ?? null),
    }) as never);

    for (let i = 0; i < AUTH_USER_CACHE_MAX_SIZE; i += 1) {
      const r = run(users[i]._id.toString());
      await authenticate(r.req, r.res, r.next);
    }
    expect(getAuthUserCacheSize()).toBe(AUTH_USER_CACHE_MAX_SIZE);
    expect(findSpy).toHaveBeenCalledTimes(AUTH_USER_CACHE_MAX_SIZE);

    // Promote user 0 to MRU
    const hit0 = run(users[0]._id.toString());
    await authenticate(hit0.req, hit0.res, hit0.next);
    expect(findSpy).toHaveBeenCalledTimes(AUTH_USER_CACHE_MAX_SIZE);

    // Insert 5001st user -> user 1 (oldest) is evicted, user 0 remains cached
    const insertExtra = run(users[AUTH_USER_CACHE_MAX_SIZE]._id.toString());
    await authenticate(insertExtra.req, insertExtra.res, insertExtra.next);
    expect(getAuthUserCacheSize()).toBe(AUTH_USER_CACHE_MAX_SIZE);
    expect(findSpy).toHaveBeenCalledTimes(AUTH_USER_CACHE_MAX_SIZE + 1);

    const hit0Again = run(users[0]._id.toString());
    await authenticate(hit0Again.req, hit0Again.res, hit0Again.next);
    expect(findSpy).toHaveBeenCalledTimes(AUTH_USER_CACHE_MAX_SIZE + 1);

    const hit1 = run(users[1]._id.toString());
    await authenticate(hit1.req, hit1.res, hit1.next);
    expect(findSpy).toHaveBeenCalledTimes(AUTH_USER_CACHE_MAX_SIZE + 2);
  });
});

describe("optionalAuthenticate", () => {
  it("continues with req.user = undefined when Authorization header is absent", async () => {
    const req = { headers: {} } as unknown as Request;
    const res = {} as Response;
    const next = vi.fn() as unknown as NextFunction;
    const findSpy = vi.spyOn(UserModel, "findById");

    await optionalAuthenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.user).toBeUndefined();
    expect(findSpy).not.toHaveBeenCalled();
  });

  it("populates req.user when a valid Bearer access token is provided", async () => {
    const user = makeUser({
      role: "student",
      accountTier: "premium",
      activeSessionId: SID,
    });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(signAccessToken(user, SID));
    await optionalAuthenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.user).toMatchObject({
      id: user._id.toString(),
      role: "student",
      email: "student@example.com",
      accountTier: "premium",
    });
  });

  it("clears req.user and continues cleanly when token is invalid, expired, or session-replaced", async () => {
    const expiredToken = jwt.sign(
      { sub: new mongoose.Types.ObjectId().toString(), role: "student", email: "s@test.com", type: "access" },
      env.JWT_ACCESS_SECRET,
      { expiresIn: -10 }
    );
    const expiredRun = run(expiredToken);
    await optionalAuthenticate(expiredRun.req, expiredRun.res, expiredRun.next);
    expect(expiredRun.next).toHaveBeenCalledWith();
    expect(expiredRun.req.user).toBeUndefined();

    const badRun = run("not-a-valid-jwt");
    await optionalAuthenticate(badRun.req, badRun.res, badRun.next);
    expect(badRun.next).toHaveBeenCalledWith();
    expect(badRun.req.user).toBeUndefined();

    const user = makeUser({ activeSessionId: "newer-session" });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);
    const replacedRun = run(signAccessToken(user, "older-session"));
    await optionalAuthenticate(replacedRun.req, replacedRun.res, replacedRun.next);
    expect(replacedRun.next).toHaveBeenCalledWith();
    expect(replacedRun.req.user).toBeUndefined();
  });
});
