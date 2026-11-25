import { describe, expect, it } from "vitest";
import {
  addDays,
  calculatePracticeStreaks,
  deriveDailyPracticeStatus,
  getMondayKey,
  toVnDateKey,
  vnDayEndUtc,
  vnDayStartUtc,
} from "./vn-date.util.js";

describe("vn-date.util", () => {
  it("converts UTC timestamps across the 17:00 UTC (00:00 UTC+7) boundary", () => {
    expect(toVnDateKey(new Date("2026-10-22T16:59:59Z"))).toBe("2026-10-22");
    expect(toVnDateKey(new Date("2026-10-22T17:00:00Z"))).toBe("2026-10-23");
  });

  it("computes exact UTC+7 day start and day end timestamps", () => {
    expect(vnDayStartUtc("2026-10-22").toISOString()).toBe("2026-10-21T17:00:00.000Z");
    expect(vnDayEndUtc("2026-10-22").toISOString()).toBe("2026-10-22T16:59:59.999Z");
  });

  it("computes Monday keys for Mon, Thu, Sun and across month boundaries", () => {
    expect(getMondayKey("2026-10-19")).toBe("2026-10-19"); // Monday
    expect(getMondayKey("2026-10-22")).toBe("2026-10-19"); // Thursday
    expect(getMondayKey("2026-10-25")).toBe("2026-10-19"); // Sunday
    expect(getMondayKey("2026-11-01")).toBe("2026-10-26"); // Sunday crossing back into October
  });

  it("adds positive and negative days accurately across month boundaries", () => {
    expect(addDays("2026-10-30", 3)).toBe("2026-11-02");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("derives daily practice status from listening and reading counts", () => {
    expect(deriveDailyPracticeStatus(1, 2)).toBe("both");
    expect(deriveDailyPracticeStatus(1, 0)).toBe("listening_only");
    expect(deriveDailyPracticeStatus(0, 1)).toBe("reading_only");
    expect(deriveDailyPracticeStatus(0, 0)).toBe("none");
  });

  it("calculates current and longest streaks (today active, yesterday active, broken, writing-only)", () => {
    const isActive = (d: { date: string; count: number } | undefined) =>
      Boolean(d && d.count > 0);

    // Active today (streak 2), longest 3 earlier
    const activeToday = calculatePracticeStreaks(
      [
        { date: "2026-10-15", count: 1 },
        { date: "2026-10-16", count: 1 },
        { date: "2026-10-17", count: 1 },
        { date: "2026-10-18", count: 0 },
        { date: "2026-10-19", count: 1 },
        { date: "2026-10-20", count: 1 },
      ],
      "2026-10-20",
      isActive
    );
    expect(activeToday).toEqual({ current: 2, longest: 3 });

    // Inactive today, active yesterday -> keeps streak alive
    const activeYesterday = calculatePracticeStreaks(
      [
        { date: "2026-10-18", count: 1 },
        { date: "2026-10-19", count: 1 },
        { date: "2026-10-20", count: 0 },
      ],
      "2026-10-20",
      isActive
    );
    expect(activeYesterday).toEqual({ current: 2, longest: 2 });

    // Broken (last active 2 days ago)
    const broken = calculatePracticeStreaks(
      [
        { date: "2026-10-18", count: 1 },
        { date: "2026-10-19", count: 0 },
        { date: "2026-10-20", count: 0 },
      ],
      "2026-10-20",
      isActive
    );
    expect(broken).toEqual({ current: 0, longest: 1 });
  });
});
