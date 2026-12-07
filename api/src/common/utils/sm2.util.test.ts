import { describe, expect, it } from "vitest";
import cases from "./sm2.cases.json" with { type: "json" };
import {
  createInitialSrsState,
  deriveVocabStatus,
  previewNextIntervals,
  sm2Next,
  type SrsQuality,
  type SrsState,
} from "./sm2.util.js";

interface RawState {
  repetitions: number;
  interval: number;
  easeFactor: number;
  nextReviewAt: string;
  lastReviewedAt: string | null;
  lapses: number;
}

interface Sm2Case {
  name: string;
  state: RawState;
  quality: SrsQuality;
  now: string;
  expected: RawState;
}

interface StatusCase {
  name: string;
  srs: { interval: number; lastReviewedAt: string | null };
  archivedAt: string | null;
  expected: string;
}

function hydrateState(raw: RawState): SrsState {
  return {
    repetitions: raw.repetitions,
    interval: raw.interval,
    easeFactor: raw.easeFactor,
    nextReviewAt: new Date(raw.nextReviewAt),
    lastReviewedAt: raw.lastReviewedAt ? new Date(raw.lastReviewedAt) : null,
    lapses: raw.lapses,
  };
}

describe("sm2Next", () => {
  for (const testCase of (cases as { sm2Cases: Sm2Case[] }).sm2Cases) {
    it(testCase.name, () => {
      const input = hydrateState(testCase.state);
      const snapshot = { ...input };
      const next = sm2Next(input, testCase.quality, new Date(testCase.now));

      // Pure function: must not mutate caller state
      expect(input).toEqual(snapshot);

      expect(next.repetitions).toBe(testCase.expected.repetitions);
      expect(next.interval).toBe(testCase.expected.interval);
      expect(next.easeFactor).toBe(testCase.expected.easeFactor);
      expect(next.lapses).toBe(testCase.expected.lapses);
      expect(next.nextReviewAt.toISOString()).toBe(testCase.expected.nextReviewAt);
      expect(next.lastReviewedAt?.toISOString()).toBe(testCase.expected.lastReviewedAt);
    });
  }

  it("creates initial SRS state with repetitions=0, interval=0, easeFactor=2.5, lapses=0", () => {
    const now = new Date("2026-12-07T02:00:00.000Z");
    const init = createInitialSrsState(now);
    expect(init).toEqual({
      repetitions: 0,
      interval: 0,
      easeFactor: 2.5,
      nextReviewAt: now,
      lastReviewedAt: null,
      lapses: 0,
    });
  });

  it("previews next intervals for UI ratings 1, 3, 4, 5", () => {
    const now = new Date("2026-12-07T03:00:00.000Z");
    const state = {
      repetitions: 2,
      interval: 6,
      easeFactor: 2.5,
      nextReviewAt: now,
      lastReviewedAt: new Date("2026-12-01T03:00:00.000Z"),
      lapses: 0,
    };

    const preview = previewNextIntervals(state, now);
    expect(preview[1]).toEqual({
      interval: 1,
      minutes: 10,
      nextReviewAt: new Date("2026-12-07T03:10:00.000Z"),
    });
    expect(preview[3]).toEqual({
      interval: 15,
      minutes: 15 * 1440,
      nextReviewAt: new Date("2026-12-22T03:00:00.000Z"),
    });
    expect(preview[4]).toEqual({
      interval: 15,
      minutes: 15 * 1440,
      nextReviewAt: new Date("2026-12-22T03:00:00.000Z"),
    });
    expect(preview[5]).toEqual({
      interval: 15,
      minutes: 15 * 1440,
      nextReviewAt: new Date("2026-12-22T03:00:00.000Z"),
    });
  });
});

describe("deriveVocabStatus", () => {
  for (const testCase of (cases as { statusCases: StatusCase[] }).statusCases) {
    it(testCase.name, () => {
      const result = deriveVocabStatus(
        {
          interval: testCase.srs.interval,
          lastReviewedAt: testCase.srs.lastReviewedAt
            ? new Date(testCase.srs.lastReviewedAt)
            : null,
        },
        testCase.archivedAt ? new Date(testCase.archivedAt) : null
      );
      expect(result).toBe(testCase.expected);
    });
  }
});
