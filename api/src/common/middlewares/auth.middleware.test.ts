import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { env } from "../../config/env.js";
import jwt from "jsonwebtoken";
import { UserModel, type IUser } from "../../modules/users/user.model.js";
import { signAccessToken, signRefreshToken } from "../../modules/auth/auth.service.js";
import { authenticate, AUTH_USER_CACHE_MAX_SIZE, getAuthUserCacheSize, invalidateAuthUserCache } from "./auth.middleware.js";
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
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);

    const { req, res, next } = run(signAccessToken(user));
    await authenticate(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.user).toEqual({
      id: user._id.toString(),
      role: "teacher",
      email: "student@example.com",
      accountTier: "free",
    });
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
