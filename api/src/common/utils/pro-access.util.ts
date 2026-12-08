import { env } from "../../config/env.js";

export interface ProAccessUserLike {
  role?: string | null;
  accountTier?: string | null;
  proExpiresAt?: Date | string | null;
  proTrialEndsAt?: Date | string | null;
}

function isFutureTimestamp(value: Date | string | null | undefined, nowMs: number): boolean {
  if (!value) return false;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) && ms > nowMs;
}

export function hasProAccess(
  user: ProAccessUserLike | undefined | null,
  now = new Date()
): boolean {
  if (!env.ENABLE_PREMIUM_TIERS) return true;
  if (!user) return false;
  if (user.role === "admin" || user.role === "teacher") return true;

  const nowMs = now.getTime();
  if (user.accountTier === "premium") {
    if (!user.proExpiresAt) return true;
    if (isFutureTimestamp(user.proExpiresAt, nowMs)) return true;
  }

  if (isFutureTimestamp(user.proExpiresAt, nowMs)) return true;
  if (isFutureTimestamp(user.proTrialEndsAt, nowMs)) return true;

  return false;
}
