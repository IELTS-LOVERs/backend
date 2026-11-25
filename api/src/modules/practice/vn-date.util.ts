export const VN_TIMEZONE = "Asia/Ho_Chi_Minh";
export const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

export type DailyPracticeStatus = "both" | "listening_only" | "reading_only" | "none";

export function toVnDateKey(date: Date): string {
  return new Date(date.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

export function vnDayStartUtc(dayKey: string): Date {
  return new Date(`${dayKey}T00:00:00+07:00`);
}

export function vnDayEndUtc(dayKey: string): Date {
  return new Date(`${dayKey}T23:59:59.999+07:00`);
}

/**
 * Returns Monday (YYYY-MM-DD) for any given local date string.
 */
export function getMondayKey(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const day = date.getUTCDay(); // 0 is Sunday, 1 is Monday...
  const diff = day === 0 ? -6 : 1 - day;
  date.setUTCDate(date.getUTCDate() + diff);
  return date.toISOString().slice(0, 10);
}

export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return date.toISOString().slice(0, 10);
}

export function deriveDailyPracticeStatus(
  listening: number,
  reading: number
): DailyPracticeStatus {
  if (listening > 0 && reading > 0) return "both";
  if (listening > 0) return "listening_only";
  if (reading > 0) return "reading_only";
  return "none";
}

export function calculatePracticeStreaks<T extends { date: string }>(
  days: T[],
  todayKey: string,
  isActive: (day: T | undefined) => boolean
): { current: number; longest: number } {
  const dayMap = new Map<string, T>(days.map((d) => [d.date, d]));
  const yesterdayKey = addDays(todayKey, -1);

  let current = 0;
  let streakCursor: string | null = null;

  if (isActive(dayMap.get(todayKey))) {
    streakCursor = todayKey;
  } else if (isActive(dayMap.get(yesterdayKey))) {
    streakCursor = yesterdayKey;
  }

  while (streakCursor) {
    const day = dayMap.get(streakCursor);
    if (isActive(day)) {
      current += 1;
      streakCursor = addDays(streakCursor, -1);
    } else {
      break;
    }
  }

  let longest = 0;
  let tempStreak = 0;
  for (const day of days) {
    if (isActive(day)) {
      tempStreak += 1;
      if (tempStreak > longest) longest = tempStreak;
    } else {
      tempStreak = 0;
    }
  }

  return { current, longest };
}
