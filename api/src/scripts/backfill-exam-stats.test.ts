import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptModel } from "../modules/attempts/attempt.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";
import { runBackfillExamStats } from "./backfill-exam-stats.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("backfill-exam-stats script", () => {
  it("aggregates submitted and expired attempts by examId and updates Exam.stats", async () => {
    const exam1 = new mongoose.Types.ObjectId();
    const exam2 = new mongoose.Types.ObjectId();
    const last1 = new Date("2026-12-06T12:00:00.000Z");
    const last2 = new Date("2026-12-05T08:00:00.000Z");

    const aggregateSpy = vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: exam1, submittedAttemptCount: 5, lastSubmittedAt: last1 },
      { _id: exam2, submittedAttemptCount: 2, lastSubmittedAt: last2 },
    ] as never);

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: exam1 },
          { _id: exam2, stats: { submittedAttemptCount: 1, lastSubmittedAt: last2 } },
        ]),
      }),
    } as never);

    const updateOneSpy = vi
      .spyOn(ExamModel, "updateOne")
      .mockResolvedValue({ modifiedCount: 1 } as never);

    const result = await runBackfillExamStats({ dryRun: false });

    expect(aggregateSpy).toHaveBeenCalledTimes(1);
    const pipeline = aggregateSpy.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(pipeline[0]).toEqual({
      $match: { status: { $in: ["submitted", "expired"] } },
    });

    expect(result.examsUpdated).toBe(2);
    expect(updateOneSpy).toHaveBeenCalledWith(
      { _id: exam1 },
      {
        $set: {
          "stats.submittedAttemptCount": 5,
          "stats.lastSubmittedAt": last1,
        },
      }
    );
    expect(updateOneSpy).toHaveBeenCalledWith(
      { _id: exam2 },
      {
        $set: {
          "stats.submittedAttemptCount": 2,
          "stats.lastSubmittedAt": last2,
        },
      }
    );
  });

  it("does not write updates when dryRun is true", async () => {
    const exam1 = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: exam1, submittedAttemptCount: 3, lastSubmittedAt: new Date("2026-12-01T00:00:00Z") },
    ] as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: exam1 }]),
      }),
    } as never);
    const updateOneSpy = vi.spyOn(ExamModel, "updateOne");

    const result = await runBackfillExamStats({ dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.examsUpdated).toBe(1);
    expect(updateOneSpy).not.toHaveBeenCalled();
  });

  it("is idempotent and skips exams whose stats already match aggregated counts", async () => {
    const exam1 = new mongoose.Types.ObjectId();
    const last1 = new Date("2026-12-06T12:00:00.000Z");

    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: exam1, submittedAttemptCount: 5, lastSubmittedAt: last1 },
    ] as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: exam1, stats: { submittedAttemptCount: 5, lastSubmittedAt: last1 } },
        ]),
      }),
    } as never);
    const updateOneSpy = vi.spyOn(ExamModel, "updateOne");

    const result = await runBackfillExamStats({ dryRun: false });

    expect(result.examsUpdated).toBe(0);
    expect(result.examsSkipped).toBe(1);
    expect(updateOneSpy).not.toHaveBeenCalled();
  });
});
