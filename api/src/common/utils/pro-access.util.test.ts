import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "../../config/env.js";
import { hasProAccess } from "./pro-access.util.js";

describe("hasProAccess", () => {
  const prevFlag = env.ENABLE_PREMIUM_TIERS;

  beforeEach(() => {
    env.ENABLE_PREMIUM_TIERS = true;
  });

  afterEach(() => {
    env.ENABLE_PREMIUM_TIERS = prevFlag;
  });

  it("returns true for everyone (even null/free) when ENABLE_PREMIUM_TIERS is false", () => {
    env.ENABLE_PREMIUM_TIERS = false;

    expect(hasProAccess(null)).toBe(true);
    expect(hasProAccess(undefined)).toBe(true);
    expect(hasProAccess({ role: "student", accountTier: "free" })).toBe(true);
  });

  it("returns false for null or undefined user when ENABLE_PREMIUM_TIERS is true", () => {
    expect(hasProAccess(null)).toBe(false);
    expect(hasProAccess(undefined)).toBe(false);
  });

  it("returns true for admin and teacher regardless of accountTier", () => {
    expect(hasProAccess({ role: "admin", accountTier: "free" })).toBe(true);
    expect(hasProAccess({ role: "teacher", accountTier: "free" })).toBe(true);
  });

  it("returns true for premium accountTier when proExpiresAt is unset or in the future, and false when expired", () => {
    const now = new Date("2026-12-07T00:00:00.000Z");

    expect(hasProAccess({ role: "student", accountTier: "premium" }, now)).toBe(true);
    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "premium",
          proExpiresAt: null,
        },
        now
      )
    ).toBe(true);
    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "premium",
          proExpiresAt: new Date("2026-12-08T00:00:00.000Z"),
        },
        now
      )
    ).toBe(true);
    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "premium",
          proExpiresAt: new Date("2026-12-06T23:59:59.000Z"),
        },
        now
      )
    ).toBe(false);
    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "premium",
          proExpiresAt: new Date("2026-12-06T23:59:59.000Z"),
          proTrialEndsAt: new Date("2026-12-08T00:00:00.000Z"),
        },
        now
      )
    ).toBe(true);
  });

  it("uses a trial for free learners and ignores stale paid expiry metadata", () => {
    const now = new Date("2026-12-07T00:00:00.000Z");

    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "free",
          proExpiresAt: new Date("2026-12-08T00:00:00.000Z"),
        },
        now
      )
    ).toBe(false);

    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "free",
          proTrialEndsAt: "2026-12-07T00:01:00.000Z",
        },
        now
      )
    ).toBe(true);
  });

  it("returns false for free student when proExpiresAt and proTrialEndsAt are expired, equal to now, or invalid", () => {
    const now = new Date("2026-12-07T00:00:00.000Z");

    expect(hasProAccess({ role: "student", accountTier: "free" }, now)).toBe(false);
    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "free",
          proExpiresAt: new Date("2026-12-07T00:00:00.000Z"),
          proTrialEndsAt: "2026-12-06T23:59:59.000Z",
        },
        now
      )
    ).toBe(false);
    expect(
      hasProAccess(
        {
          role: "student",
          accountTier: "free",
          proExpiresAt: "not-a-date",
          proTrialEndsAt: null,
        },
        now
      )
    ).toBe(false);
  });
});
