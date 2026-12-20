import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AttemptModel } from "../modules/attempts/attempt.model.js";
import * as attemptService from "../modules/attempts/attempt.service.js";
import { runAutoFinalize, STALE_SUBMIT_LOCK_MS } from "./auto-finalize.js";

describe("runAutoFinalize", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("releases stale isSubmitting locks, streams candidates via cursor, and finalizes as expired", async () => {
    const now = new Date("2026-10-01T12:00:00.000Z").getTime();
    const attempt1 = {
      _id: new mongoose.Types.ObjectId(),
      examId: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(),
      expiresAt: new Date("2026-10-01T11:50:00.000Z"),
      scoringMode: "band" as const,
      scores: {},
    };
    const attempt2 = {
      _id: new mongoose.Types.ObjectId(),
      examId: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(),
      expiresAt: new Date("2026-10-01T11:55:00.000Z"),
      scoringMode: "raw" as const,
      scores: {},
    };

    const updateManySpy = vi
      .spyOn(AttemptModel, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 2 } as never);

    async function* attemptCursor() {
      yield attempt1;
      yield attempt2;
    }

    const leanMock = vi.fn().mockReturnValue({
      cursor: () => attemptCursor(),
    });
    const selectMock = vi.fn().mockReturnValue({ lean: leanMock });
    const findSpy = vi
      .spyOn(AttemptModel, "find")
      .mockReturnValueOnce({ select: selectMock } as never);

    const finalizeSpy = vi
      .spyOn(attemptService, "finalizeAttempt")
      .mockResolvedValue({
        attemptId: attempt1._id.toString(),
        status: "expired",
        submittedAt: attempt1.expiresAt,
        scores: {},
      });

    const result = await runAutoFinalize({ now });

    expect(result).toEqual({
      staleLocksReleased: 2,
      candidatesFound: 2,
      finalized: 2,
      failed: 0,
    });

    const expectedStaleCutoff = new Date(now - STALE_SUBMIT_LOCK_MS);
    expect(updateManySpy).toHaveBeenCalledWith(
      {
        status: "in_progress",
        isSubmitting: true,
        updatedAt: { $lt: expectedStaleCutoff },
      },
      { $set: { isSubmitting: false } }
    );

    expect(findSpy).toHaveBeenCalledWith({
      status: "in_progress",
      expiresAt: { $lt: expect.any(Date) },
      isSubmitting: { $ne: true },
      isUnlimitedTime: { $ne: true },
    });
    expect(selectMock).toHaveBeenCalledWith(
      "_id examId studentId assignmentId expiresAt scoringMode bandConversionSnapshot scores"
    );
    expect(finalizeSpy).toHaveBeenCalledTimes(2);
    expect(finalizeSpy).toHaveBeenNthCalledWith(
      1,
      attempt1,
      attempt1.expiresAt,
      "Bài thi đã được tự động nộp do hết thời gian làm bài.",
      "expired"
    );
    expect(finalizeSpy).toHaveBeenNthCalledWith(
      2,
      attempt2,
      attempt2.expiresAt,
      "Bài thi đã được tự động nộp do hết thời gian làm bài.",
      "expired"
    );
  });

  it("continues processing remaining attempts when one finalization fails", async () => {
    const now = new Date("2026-10-01T12:00:00.000Z").getTime();
    const attempt1 = {
      _id: new mongoose.Types.ObjectId(),
      examId: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(),
      expiresAt: new Date("2026-10-01T11:50:00.000Z"),
    };
    const attempt2 = {
      _id: new mongoose.Types.ObjectId(),
      examId: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(),
      expiresAt: new Date("2026-10-01T11:55:00.000Z"),
    };

    vi.spyOn(AttemptModel, "updateMany").mockResolvedValueOnce({
      modifiedCount: 0,
    } as never);
    async function* attemptCursor() {
      yield attempt1;
      yield attempt2;
    }

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockReturnValue({
          cursor: () => attemptCursor(),
        }),
      }),
    } as never);

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const finalizeSpy = vi
      .spyOn(attemptService, "finalizeAttempt")
      .mockRejectedValueOnce(new Error("DB error"))
      .mockResolvedValueOnce({
        attemptId: attempt2._id.toString(),
        status: "expired",
        submittedAt: attempt2.expiresAt,
        scores: {},
      });

    const result = await runAutoFinalize({ now, staleLockMs: 60_000 });

    expect(result).toEqual({
      staleLocksReleased: 0,
      candidatesFound: 2,
      finalized: 1,
      failed: 1,
    });
    expect(finalizeSpy).toHaveBeenCalledTimes(2);
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });
});
