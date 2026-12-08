import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../../config/env.js";
import { UnauthorizedError } from "../errors/AppError.js";
import { logger } from "../utils/logger.js";
import { UserModel, type TeacherMode } from "../../modules/users/user.model.js";
import { isSingleDeviceRole } from "../../modules/auth/auth.policy.js";

export interface AccessTokenPayload {
  sub: string;
  role: string;
  email: string;
  tokenVersion?: number;
  type?: "access";
  sid?: string;
  tm?: TeacherMode;
}

/** The authenticated principal attached by {@link authenticate}. */
export type AuthenticatedUser = NonNullable<Request["user"]>;

/**
 * Returns the authenticated user or throws 401. Controllers previously
 * duplicated this guard; keep one copy here so the error shape stays stable.
 */
export function requireUser(req: Request): AuthenticatedUser {
  if (!req.user) {
    throw new UnauthorizedError(
      "UNAUTHORIZED",
      "Token không hợp lệ hoặc thiếu Authorization Header."
    );
  }
  return req.user;
}

export interface CachedAuthUser {
  id: string;
  status: string;
  accountTier?: "free" | "premium";
  proExpiresAt?: Date | null;
  proTrialEndsAt?: Date | null;
  gradingCredits?: number;
  tokenVersion?: number;
  role: string;
  email: string;
  teacherMode?: TeacherMode;
  explicitTeacherMode?: TeacherMode;
  activeSessionId?: string | null;
  cachedAt: number;
}

const AUTH_USER_CACHE_TTL_MS = 15_000;
export const AUTH_USER_CACHE_MAX_SIZE = 5000;
const authUserCache = new Map<string, CachedAuthUser>();

export function getAuthUserCacheSize(): number {
  return authUserCache.size;
}

export function invalidateAuthUserCache(userId?: string): void {
  if (userId) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
}

function setAuthUserCacheEntry(userId: string, entry: CachedAuthUser, now: number): void {
  authUserCache.delete(userId);

  if (authUserCache.size >= AUTH_USER_CACHE_MAX_SIZE) {
    for (const [key, value] of authUserCache) {
      if (now - value.cachedAt > AUTH_USER_CACHE_TTL_MS) {
        authUserCache.delete(key);
      }
    }
  }

  while (authUserCache.size >= AUTH_USER_CACHE_MAX_SIZE) {
    const oldestKey = authUserCache.keys().next().value;
    if (oldestKey === undefined) break;
    authUserCache.delete(oldestKey);
  }

  authUserCache.set(userId, entry);
}

/**
 * FIX-05: authenticates the bearer access token AND checks the live user state,
 * so a suspended account or a bumped `tokenVersion` (password change / admin
 * reset / replay detection) immediately invalidates outstanding access tokens.
 * The role is taken from the database, not the token, so role changes apply at
 * once. FIX-20: tokens carry a `type` discriminator (legacy tokens without one
 * are still accepted during the transition; wrong types are rejected).
 * Uses an in-memory cache with short 15s TTL to eliminate duplicate DB reads
 * on high-frequency requests.
 */
async function resolveAuthenticatedUser(token: string): Promise<AuthenticatedUser> {
  let payload: AccessTokenPayload;

  try {
    payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as AccessTokenPayload;
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError("TOKEN_EXPIRED", "Access Token đã hết hạn.");
    }

    throw new UnauthorizedError("UNAUTHORIZED", "Token không hợp lệ.");
  }

  // FIX-20: reject non-access tokens (tolerant of legacy tokens lacking `type`).
  if (payload.type && payload.type !== "access") {
    throw new UnauthorizedError("UNAUTHORIZED", "Token không hợp lệ.");
  }

  const now = Date.now();
  const cachedUser = authUserCache.get(payload.sub);
  let userState: CachedAuthUser | undefined;

  if (cachedUser && now - cachedUser.cachedAt <= AUTH_USER_CACHE_TTL_MS) {
    // Promote to MRU
    authUserCache.delete(payload.sub);
    authUserCache.set(payload.sub, cachedUser);
    userState = cachedUser;
  } else if (cachedUser) {
    authUserCache.delete(payload.sub);
  }

  if (!userState) {
    const user = await UserModel.findById(payload.sub).select(
      "status accountTier proExpiresAt proTrialEndsAt gradingCredits tokenVersion role email activeSessionId teacherProfile"
    );

    if (!user) {
      authUserCache.delete(payload.sub);
      throw new UnauthorizedError("UNAUTHORIZED", "Tài khoản không khả dụng.");
    }

    const explicitTeacherMode: TeacherMode | undefined =
      user.role === "teacher" ? user.teacherProfile?.mode : undefined;
    const teacherMode: TeacherMode | undefined =
      user.role === "teacher" ? (explicitTeacherMode ?? "full") : undefined;

    userState = {
      id: user._id.toString(),
      status: user.status,
      accountTier: (user.accountTier as "free" | "premium" | undefined) ?? "free",
      ...(user.proExpiresAt ? { proExpiresAt: user.proExpiresAt } : {}),
      ...(user.proTrialEndsAt ? { proTrialEndsAt: user.proTrialEndsAt } : {}),
      ...(typeof user.gradingCredits === "number"
        ? { gradingCredits: user.gradingCredits }
        : {}),
      tokenVersion: user.tokenVersion,
      role: user.role,
      email: user.email,
      ...(teacherMode !== undefined ? { teacherMode } : {}),
      ...(explicitTeacherMode !== undefined ? { explicitTeacherMode } : {}),
      activeSessionId: user.activeSessionId,
      cachedAt: now,
    };
    setAuthUserCacheEntry(payload.sub, userState, now);
  }

  if (userState.status !== "active") {
    throw new UnauthorizedError("UNAUTHORIZED", "Tài khoản không khả dụng.");
  }

  if ((payload.tokenVersion ?? 0) !== (userState.tokenVersion ?? 0)) {
    throw new UnauthorizedError("TOKEN_REVOKED", "Phiên đăng nhập đã bị thu hồi.");
  }

  // Single-device policy (last-login-wins): the access token must belong to
  // the currently active session. Legacy tokens without `sid` are asked to
  // refresh once so they can be upgraded in place.
  if (isSingleDeviceRole(userState.role)) {
    if (!payload.sid || !userState.activeSessionId) {
      throw new UnauthorizedError(
        "SESSION_REQUIRED",
        "Phiên đăng nhập cần được làm mới. Vui lòng thử lại."
      );
    }

    if (payload.sid !== userState.activeSessionId) {
      throw new UnauthorizedError(
        "SESSION_REPLACED",
        "Phiên đăng nhập đã được thay thế bởi thiết bị khác."
      );
    }
  }

  return {
    id: userState.id,
    role: userState.role,
    email: userState.email,
    accountTier: userState.accountTier ?? "free",
    ...(userState.proExpiresAt ? { proExpiresAt: userState.proExpiresAt } : {}),
    ...(userState.proTrialEndsAt ? { proTrialEndsAt: userState.proTrialEndsAt } : {}),
    ...(userState.gradingCredits !== undefined
      ? { gradingCredits: userState.gradingCredits }
      : {}),
    ...(userState.explicitTeacherMode !== undefined
      ? { teacherMode: userState.explicitTeacherMode }
      : {}),
  };
}

export async function authenticate(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const header = req.headers.authorization;

  if (!header || !header.startsWith("Bearer ")) {
    next(
      new UnauthorizedError(
        "UNAUTHORIZED",
        "Token không hợp lệ hoặc thiếu Authorization Header."
      )
    );
    return;
  }

  const token = header.slice("Bearer ".length).trim();

  try {
    req.user = await resolveAuthenticatedUser(token);
    next();
  } catch (error) {
    next(error);
  }
}

export async function optionalAuthenticate(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const header = req.headers.authorization;

  if (!header || !header.startsWith("Bearer ")) {
    req.user = undefined;
    next();
    return;
  }

  const token = header.slice("Bearer ".length).trim();
  if (!token) {
    req.user = undefined;
    next();
    return;
  }

  try {
    req.user = await resolveAuthenticatedUser(token);
  } catch (error) {
    req.user = undefined;
    if (!(error instanceof UnauthorizedError)) {
      logger.warn("auth.optional_authenticate_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  next();
}
