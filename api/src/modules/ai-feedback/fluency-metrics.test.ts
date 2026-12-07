import { describe, expect, it } from "vitest";
import { computeFluencyMetrics } from "./fluency-metrics.js";

describe("computeFluencyMetrics", () => {
  it("computes WPM, speakingSec from speechActivity, wordCount, longPauses >= 2.0s, and fillers", () => {
    const transcriptText =
      "Well, um, I usually, like, read books because, you know, uh, they help me relax.";
    const speechActivity = [
      { start: 0.5, end: 2.5 }, // 2.0s
      { start: 4.5, end: 7.5 }, // 3.0s (gap 2.0s -> long pause)
      { start: 8.5, end: 11.5 }, // 3.0s (gap 1.0s -> NOT long pause)
      { start: 14.0, end: 16.0 }, // 2.0s (gap 2.5s -> long pause)
    ];

    const result = computeFluencyMetrics(transcriptText, [], speechActivity, 20);

    // speakingSec = 2 + 3 + 3 + 2 = 10s
    expect(result.speakingSec).toBe(10);
    // words: Well, um, I, usually, like, read, books, because, you, know, uh, they, help, me, relax = 15
    expect(result.wordCount).toBe(15);
    // wpm = round(15 / (10 / 60)) = 90
    expect(result.wpm).toBe(90);

    expect(result.longPauses).toEqual([
      { start: 2.5, end: 4.5, durationSec: 2 },
      { start: 11.5, end: 14, durationSec: 2.5 },
    ]);

    expect(result.fillers.total).toBe(4);
    expect(result.fillers.byWord).toEqual({
      um: 1,
      like: 1,
      "you know": 1,
      uh: 1,
    });
    // 4 fillers / (10 / 60) = 24
    expect(result.fillersPerMinute).toBe(24);
  });

  it("does NOT count 'like' as a filler when used as a normal verb or preposition", () => {
    const transcriptText = "I like reading books because it feels like a journey, sort of, I mean really fun.";
    const result = computeFluencyMetrics(
      transcriptText,
      [{ start: 0, end: 12, text: transcriptText }],
      [],
      15
    );

    expect(result.speakingSec).toBe(12);
    expect(result.fillers.byWord.like).toBeUndefined();
    expect(result.fillers.byWord["sort of"]).toBe(1);
    expect(result.fillers.byWord["i mean"]).toBe(1);
    expect(result.fillers.total).toBe(2);
  });

  it("falls back to segment durations and then durationSec when speechActivity is absent", () => {
    const segResult = computeFluencyMetrics(
      "Hello world today.",
      [
        { start: 0, end: 2, text: "Hello" },
        { start: 4.2, end: 6.2, text: "world today." },
      ],
      [],
      10
    );

    expect(segResult.speakingSec).toBe(4);
    expect(segResult.longPauses).toEqual([{ start: 2, end: 4.2, durationSec: 2.2 }]);
    expect(segResult.wordCount).toBe(3);
    expect(segResult.wpm).toBe(45);

    const durResult = computeFluencyMetrics("One two three four five six.", [], [], 3);
    expect(durResult.speakingSec).toBe(3);
    expect(durResult.longPauses).toEqual([]);
    expect(durResult.wpm).toBe(120);
  });

  it("handles empty transcript and zero duration safely", () => {
    const result = computeFluencyMetrics("   ", [], [], 0);
    expect(result).toEqual({
      wpm: 0,
      speakingSec: 0,
      wordCount: 0,
      longPauses: [],
      fillers: { total: 0, byWord: {} },
      fillersPerMinute: 0,
    });
  });

  it("counts erm, er, ah, hmm, kind of fillers case-insensitively", () => {
    const text = "Erm, ER, ah, hmm, it is kind of interesting.";
    const result = computeFluencyMetrics(text, [], [{ start: 0, end: 6 }], 6);
    expect(result.fillers.total).toBe(5);
    expect(result.fillers.byWord).toEqual({
      erm: 1,
      er: 1,
      ah: 1,
      hmm: 1,
      "kind of": 1,
    });
  });
});
