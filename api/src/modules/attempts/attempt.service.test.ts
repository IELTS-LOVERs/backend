import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as attemptService from "./attempt.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("attempt.service barrel exports & spy compatibility", () => {
  it("re-exports all lifecycle, reporting, builder, and grading functions", () => {
    expect(typeof attemptService.startAttempt).toBe("function");
    expect(typeof attemptService.finalizeAttempt).toBe("function");
    expect(typeof attemptService.getAttemptForRecovery).toBe("function");
    expect(typeof attemptService.getAttemptRevision).toBe("function");
    expect(typeof attemptService.getAttemptExam).toBe("function");
    expect(typeof attemptService.autosaveAnswers).toBe("function");
    expect(typeof attemptService.submitAttempt).toBe("function");
    expect(typeof attemptService.getAttemptResult).toBe("function");
    expect(typeof attemptService.getMyAttempts).toBe("function");
    expect(typeof attemptService.getAttemptReview).toBe("function");
    expect(typeof attemptService.listSubmissions).toBe("function");
    expect(typeof attemptService.buildCandidateExam).toBe("function");
    expect(typeof attemptService.buildResultDetails).toBe("function");
    expect(typeof attemptService.shouldEnforceWordLimit).toBe("function");
  });

  it("keeps finalizeAttempt configurable for vi.spyOn(attemptService, 'finalizeAttempt')", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const submittedAt = new Date("2026-11-25T12:00:00.000Z");

    const spy = vi
      .spyOn(attemptService, "finalizeAttempt")
      .mockResolvedValueOnce({
        attemptId: attemptId.toString(),
        status: "expired",
        submittedAt,
        scores: {},
      });

    const result = await attemptService.finalizeAttempt(
      { _id: attemptId } as never,
      submittedAt,
      "auto",
      "expired"
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("expired");
  });
});
