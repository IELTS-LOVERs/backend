import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserVocabularyModel } from "./user-vocabulary.model.js";
import { VocabularyReviewLogModel } from "./vocabulary-review-log.model.js";
import { getVocabularyStats } from "./vocabulary.service.js";

function makeLeanQuery<T>(value: T) {
  return {
    select: vi.fn().mockReturnThis(),
    lean: vi.fn().mockResolvedValue(value),
  };
}

describe("vocabulary.stats (Asia/Ho_Chi_Minh timezone)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("uses VN 23:59:59.999 (16:59:59.999Z) boundary for dueToday", async () => {
    vi.useFakeTimers();
    // 2026-12-07 23:00:00+07:00 === 2026-12-07 16:00:00Z
    vi.setSystemTime(new Date("2026-12-07T16:00:00.000Z"));

    const userId = new mongoose.Types.ObjectId().toString();
    const capturedQueries: Array<Record<string, unknown>> = [];

    vi.spyOn(UserVocabularyModel, "countDocuments").mockImplementation(((query: unknown) => {
      capturedQueries.push(query as Record<string, unknown>);
      return Promise.resolve(0);
    }) as never);
    vi.spyOn(VocabularyReviewLogModel, "find").mockImplementation((() =>
      makeLeanQuery([])
    ) as never);

    await getVocabularyStats(userId);

    const dueQuery = capturedQueries.find((q) => "srs.nextReviewAt" in q);
    expect(dueQuery).toBeDefined();
    const lteDate = (dueQuery?.["srs.nextReviewAt"] as { $lte: Date }).$lte;
    // End of 2026-12-07 in VN is 2026-12-07T16:59:59.999Z
    expect(lteDate.toISOString()).toBe("2026-12-07T16:59:59.999Z");

    // 1 hour and 1 second later -> 2026-12-08 00:00:01+07:00 (17:00:01Z)
    capturedQueries.length = 0;
    vi.setSystemTime(new Date("2026-12-07T17:00:01.000Z"));
    await getVocabularyStats(userId);

    const nextDayDueQuery = capturedQueries.find((q) => "srs.nextReviewAt" in q);
    const nextDayLte = (nextDayDueQuery?.["srs.nextReviewAt"] as { $lte: Date }).$lte;
    expect(nextDayLte.toISOString()).toBe("2026-12-08T16:59:59.999Z");
  });

  it("computes total, mastered, dueToday, newCount, learning, and VN streakDays across UTC midnight", async () => {
    vi.useFakeTimers();
    // 2026-12-08 00:30:00+07:00 === 2026-12-07 17:30:00Z
    vi.setSystemTime(new Date("2026-12-07T17:30:00.000Z"));

    const userId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(UserVocabularyModel, "countDocuments")
      .mockResolvedValueOnce(10 as never) // total
      .mockResolvedValueOnce(3 as never) // mastered
      .mockResolvedValueOnce(4 as never) // dueToday
      .mockResolvedValueOnce(5 as never) // newCount
      .mockResolvedValueOnce(2 as never); // learning

    // Reviewed on VN 2026-12-08 (17:10Z Dec 7), VN 2026-12-07 (02:00Z Dec 7), VN 2026-12-06 (16:50Z Dec 6)
    vi.spyOn(VocabularyReviewLogModel, "find").mockImplementationOnce((() =>
      makeLeanQuery([
        { reviewedAt: new Date("2026-12-07T17:10:00.000Z") }, // VN 2026-12-08
        { reviewedAt: new Date("2026-12-07T02:00:00.000Z") }, // VN 2026-12-07
        { reviewedAt: new Date("2026-12-06T16:50:00.000Z") }, // VN 2026-12-06 (23:50 VN)
      ])
    ) as never);

    const stats = await getVocabularyStats(userId);
    expect(stats).toEqual({
      total: 10,
      mastered: 3,
      dueToday: 4,
      newCount: 5,
      learning: 2,
      streakDays: 3,
    });
  });

  it("keeps streakDays alive when yesterday (VN) had reviews even if today has none yet, and resets to 0 when broken", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T05:00:00.000Z")); // VN 2026-12-08 12:00

    const userId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(UserVocabularyModel, "countDocuments").mockResolvedValue(0 as never);

    vi.spyOn(VocabularyReviewLogModel, "find").mockImplementationOnce((() =>
      makeLeanQuery([
        { reviewedAt: new Date("2026-12-07T10:00:00.000Z") }, // VN 2026-12-07
        { reviewedAt: new Date("2026-12-06T10:00:00.000Z") }, // VN 2026-12-06
      ])
    ) as never);

    const alive = await getVocabularyStats(userId);
    expect(alive.streakDays).toBe(2);

    vi.spyOn(VocabularyReviewLogModel, "find").mockImplementationOnce((() =>
      makeLeanQuery([
        { reviewedAt: new Date("2026-12-06T10:00:00.000Z") }, // VN 2026-12-06 (missed Dec 7)
      ])
    ) as never);

    const broken = await getVocabularyStats(userId);
    expect(broken.streakDays).toBe(0);
  });
});
