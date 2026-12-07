export type SrsQuality = 0 | 1 | 2 | 3 | 4 | 5;
export type SrsRatingQuality = 1 | 3 | 4 | 5;

export type StoredVocabStatus = "new" | "learning" | "mastered";
export type VocabStatus = StoredVocabStatus | "archived";

export interface SrsState {
  repetitions: number;
  interval: number; // days
  easeFactor: number;
  nextReviewAt: Date;
  lastReviewedAt?: Date | null;
  lapses: number;
}

export interface NextIntervalPreview {
  interval: number;
  minutes: number;
  nextReviewAt: Date;
}

export type NextIntervalsMap = Record<SrsRatingQuality, NextIntervalPreview>;

export const SRS_RATING_QUALITIES: readonly SrsRatingQuality[] = [1, 3, 4, 5];
export const MASTERED_INTERVAL_DAYS = 21;
export const FORGOT_DELAY_MINUTES = 10;
export const MIN_EASE_FACTOR = 1.3;
export const DEFAULT_EASE_FACTOR = 2.5;

export function createInitialSrsState(now: Date = new Date()): SrsState {
  return {
    repetitions: 0,
    interval: 0,
    easeFactor: DEFAULT_EASE_FACTOR,
    nextReviewAt: now,
    lastReviewedAt: null,
    lapses: 0,
  };
}

export function sm2Next(state: SrsState, quality: SrsQuality, now: Date): SrsState {
  let { repetitions, interval, easeFactor, lapses } = state;

  if (quality >= 3) {
    interval =
      repetitions === 0
        ? 1
        : repetitions === 1
          ? 6
          : Math.round(interval * easeFactor);
    repetitions += 1;
  } else {
    repetitions = 0;
    interval = 1;
    lapses += 1;
  }

  easeFactor = Math.max(
    MIN_EASE_FACTOR,
    easeFactor + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02))
  );

  const minutes = quality < 3 ? FORGOT_DELAY_MINUTES : interval * 1440;

  return {
    repetitions,
    interval,
    easeFactor: Math.round(easeFactor * 100) / 100,
    nextReviewAt: new Date(now.getTime() + minutes * 60_000),
    lastReviewedAt: now,
    lapses,
  };
}

export function deriveStoredVocabStatus(
  srs: Pick<SrsState, "lastReviewedAt" | "interval">
): StoredVocabStatus {
  if (srs.lastReviewedAt == null) return "new";
  if (srs.interval >= MASTERED_INTERVAL_DAYS) return "mastered";
  return "learning";
}

export function deriveVocabStatus(
  srs: Pick<SrsState, "lastReviewedAt" | "interval">,
  archivedAt?: Date | null
): VocabStatus {
  if (archivedAt) return "archived";
  return deriveStoredVocabStatus(srs);
}

export function previewNextIntervals(
  srs: SrsState,
  now: Date = new Date()
): NextIntervalsMap {
  const result = {} as NextIntervalsMap;
  for (const quality of SRS_RATING_QUALITIES) {
    const next = sm2Next(srs, quality, now);
    const minutes = quality < 3 ? FORGOT_DELAY_MINUTES : next.interval * 1440;
    result[quality] = {
      interval: next.interval,
      minutes,
      nextReviewAt: next.nextReviewAt,
    };
  }
  return result;
}
