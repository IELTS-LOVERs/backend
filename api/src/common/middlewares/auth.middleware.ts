import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../../config/env.js";
import { UnauthorizedError } from "../errors/AppError.js";
import { UserModel } from "../../modules/users/user.model.js";
import { isSingleDeviceRole } from "../../modules/auth/auth.policy.js";

export interface AccessTokenPayload {
  sub: string;
  role: string;
  email: string;
  tokenVersion?: number;
  type?: "access";
  sid?: string;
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
  tokenVersion?: number;
  role: string;
  email: string;
  activeSessionId?: string | null;
  cachedAt: number;
}

const AUTH_USER_CACHE_TTL_MS = 15_000;
const authUserCache = new Map<string, CachedAuthUser>();

export function invalidateAuthUserCache(userId?: string): void {
  if (userId) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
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

  let payload: AccessTokenPayload;

  try {
    payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as AccessTokenPayload;
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      next(new UnauthorizedError("TOKEN_EXPIRED", "Access Token đã hết hạn."));
      return;
    }

    next(new UnauthorizedError("UNAUTHORIZED", "Token không hợp lệ."));
    return;
  }

  // FIX-20: reject non-access tokens (tolerant of legacy tokens lacking `type`).
  if (payload.type && payload.type !== "access") {
    next(new UnauthorizedError("UNAUTHORIZED", "Token không hợp lệ."));
    return;
  }

  try {
    const now = Date.now();
    let userState = authUserCache.get(payload.sub);

    if (!userState || now - userState.cachedAt > AUTH_USER_CACHE_TTL_MS) {
      const user = await UserModel.findById(payload.sub).select(
        "status accountTier tokenVersion role email activeSessionId"
      );

      if (!user) {
        authUserCache.delete(payload.sub);
        next(new UnauthorizedError("UNAUTHORIZED", "Tài khoản không khả dụng."));
        return;
      }

      userState = {
        id: user._id.toString(),
        status: user.status,
        accountTier: (user.accountTier as "free" | "premium" | undefined) ?? "free",
        tokenVersion: user.tokenVersion,
        role: user.role,
        email: user.email,
        activeSessionId: user.activeSessionId,
        cachedAt: now,
      };
      authUserCache.set(payload.sub, userState);
    }

    if (userState.status !== "active") {
      next(new UnauthorizedError("UNAUTHORIZED", "Tài khoản không khả dụng."));
      return;
    }

    if ((payload.tokenVersion ?? 0) !== (userState.tokenVersion ?? 0)) {
      next(new UnauthorizedError("TOKEN_REVOKED", "Phiên đăng nhập đã bị thu hồi."));
      return;
    }

    // Single-device policy (last-login-wins): the access token must belong to
    // the currently active session. Legacy tokens without `sid` are asked to
    // refresh once so they can be upgraded in place.
    if (isSingleDeviceRole(userState.role)) {
      if (!payload.sid || !userState.activeSessionId) {
        next(
          new UnauthorizedError(
            "SESSION_REQUIRED",
            "Phiên đăng nhập cần được làm mới. Vui lòng thử lại."
          )
        );
        return;
      }

      if (payload.sid !== userState.activeSessionId) {
        next(
          new UnauthorizedError(
            "SESSION_REPLACED",
            "Phiên đăng nhập đã được thay thế bởi thiết bị khác."
          )
        );
        return;
      }
    }

    req.user = {
      id: userState.id,
      role: userState.role,
      email: userState.email,
      accountTier: userState.accountTier ?? "free",
    };
    next();
  } catch (error) {
    next(error);
  }
}
