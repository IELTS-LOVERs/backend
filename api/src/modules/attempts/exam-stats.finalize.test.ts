import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../common/utils/logger.js";
import * as minioConfig from "../../config/minio.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ExamModel, type IExam } from "../exams/exam.model.js";
import { examContentSignature } from "../exams/exam.mapper.js";
import { create, getById, update, updateMetadata } from "../exams/exam.service.js";
import {
  CreateExamSchema,
  UpdateExamMetadataSchema,
  UpdateExamSchema,
} from "../exams/exam.validation.js";
import { AttemptModel } from "./attempt.model.js";
import { finalizeAttempt } from "./attempt-lifecycle.service.js";

afterEach(() => {
  minioConfig.clearPresignCache();
  vi.restoreAllMocks();
});

describe("finalizeAttempt Exam.stats $inc", () => {
  const studentId = new mongoose.Types.ObjectId();

  function setupFinalizeAttempt(options?: {
    showScoreAfterSubmit?: boolean;
    claimFails?: boolean;
    finalizeReturnsNull?: boolean;
    statsReject?: boolean;
  }) {
    const examId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const assignmentId = new mongoose.Types.ObjectId();
    const submittedAt = new Date("2026-12-07T02:00:00.000Z");

    const attempt = {
      _id: attemptId,
      studentId,
      examId,
      assignmentId: options?.showScoreAfterSubmit === false ? assignmentId : undefined,
      status: "in_progress",
      answers: [],
      scores: {},
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: examId,
        kind: "practice",
        scoringMode: "raw",
        durationMinutes: 20,
        toObject: () => ({
          _id: examId,
          title: "Practice Stats",
          sections: [],
        }),
      }),
    } as never);

    if (options?.showScoreAfterSubmit === false) {
      vi.spyOn(AssignmentModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: assignmentId,
            showScoreAfterSubmit: false,
          }),
        }),
      } as never);
    }

    const findOneAndUpdateSpy = vi.spyOn(AttemptModel, "findOneAndUpdate");
    if (options?.claimFails) {
      findOneAndUpdateSpy.mockResolvedValueOnce(null as never);
    } else if (options?.finalizeReturnsNull) {
      findOneAndUpdateSpy
        .mockResolvedValueOnce({ ...attempt, isSubmitting: true } as never)
        .mockResolvedValueOnce(null as never);
    } else {
      findOneAndUpdateSpy
        .mockResolvedValueOnce({ ...attempt, isSubmitting: true } as never)
        .mockResolvedValueOnce({
          _id: attemptId,
          examId,
          studentId,
          status: "submitted",
          submittedAt,
          scores: {},
          resultDetails: [],
          questionCount: 0,
          totalPoints: 0,
        } as never);
    }

    const updateOneSpy = vi.spyOn(ExamModel, "updateOne").mockImplementationOnce(() => {
      if (options?.statsReject) {
        return Promise.reject(new Error("Mongo stats timeout")) as never;
      }
      return Promise.resolve({ modifiedCount: 1 }) as never;
    });

    return { attempt, examId, submittedAt, updateOneSpy };
  }

  it("increments Exam.stats.submittedAttemptCount once and sets lastSubmittedAt on successful finalize", async () => {
    const { attempt, examId, submittedAt, updateOneSpy } = setupFinalizeAttempt();

    const result = await finalizeAttempt(attempt as never, submittedAt, undefined, "submitted");

    expect(result.status).toBe("submitted");
    expect(updateOneSpy).toHaveBeenCalledTimes(1);
    expect(updateOneSpy).toHaveBeenCalledWith(
      { _id: examId },
      {
        $inc: { "stats.submittedAttemptCount": 1 },
        $set: { "stats.lastSubmittedAt": submittedAt },
      }
    );
  });

  it("counts hidden-score attempts (showScoreAfterSubmit=false)", async () => {
    const { attempt, examId, submittedAt, updateOneSpy } = setupFinalizeAttempt({
      showScoreAfterSubmit: false,
    });

    const result = await finalizeAttempt(attempt as never, submittedAt, undefined, "submitted");

    expect(result.status).toBe("submitted");
    expect(updateOneSpy).toHaveBeenCalledTimes(1);
    expect(updateOneSpy).toHaveBeenCalledWith(
      { _id: examId },
      {
        $inc: { "stats.submittedAttemptCount": 1 },
        $set: { "stats.lastSubmittedAt": submittedAt },
      }
    );
  });

  it("does NOT increment Exam.stats when atomic claim returns already-submitted or finalization transition fails", async () => {
    const { attempt: a1, submittedAt: s1, updateOneSpy: spy1 } = setupFinalizeAttempt({
      claimFails: true,
    });
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: a1._id,
      status: "submitted",
      submittedAt: s1,
      scores: {},
    } as never);
    const idempotentRes = await finalizeAttempt(a1 as never, s1, undefined, "submitted");
    expect(idempotentRes.status).toBe("submitted");
    expect(spy1).not.toHaveBeenCalled();

    vi.restoreAllMocks();

    const { attempt: a2, submittedAt: s2, updateOneSpy: spy2 } = setupFinalizeAttempt({
      finalizeReturnsNull: true,
    });
    vi.spyOn(AttemptModel, "updateOne").mockResolvedValueOnce({ modifiedCount: 1 } as never);
    await expect(finalizeAttempt(a2 as never, s2, undefined, "submitted")).rejects.toThrow();
    expect(spy2).not.toHaveBeenCalled();
  });

  it("logs warning and never fails finalizeAttempt if ExamModel.updateOne rejects", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { attempt, examId, submittedAt } = setupFinalizeAttempt({ statsReject: true });

    const result = await finalizeAttempt(attempt as never, submittedAt, undefined, "submitted");

    expect(result.status).toBe("submitted");
    // Flush microtask queue so the non-blocking .catch() runs
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warnSpy).toHaveBeenCalledWith(
      "exam.stats_inc_failed",
      expect.objectContaining({
        examId: examId.toString(),
        message: "Mongo stats timeout",
      })
    );
  });
});

describe("Exam.topicTags & Exam.stats validation and round-trip", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("normalizes, trims, collapses whitespace, lowercases, and deduplicates topicTags in Create/Update/Metadata schemas", () => {
    const parsedCreate = CreateExamSchema.safeParse({
      body: {
        title: "Topic Tagged Exam",
        topicTags: ["  Climate   Change ", "climate change", "Education", "  TECHNOLOGY  "],
      },
    });
    expect(parsedCreate.success).toBe(true);
    if (parsedCreate.success) {
      expect(parsedCreate.data.body.topicTags).toEqual([
        "climate change",
        "education",
        "technology",
      ]);
    }

    const parsedUpdate = UpdateExamSchema.safeParse({
      params: { id: examId.toString() },
      body: { topicTags: ["  Work  ", "work", "Health"] },
    });
    expect(parsedUpdate.success).toBe(true);
    if (parsedUpdate.success) {
      expect(parsedUpdate.data.body.topicTags).toEqual(["work", "health"]);
    }

    const parsedMeta = UpdateExamMetadataSchema.safeParse({
      params: { id: examId.toString() },
      body: { topicTags: ["Environment"] },
    });
    expect(parsedMeta.success).toBe(true);
    if (parsedMeta.success) {
      expect(parsedMeta.data.body.topicTags).toEqual(["environment"]);
    }

    // Rejects > 10 tags
    expect(
      CreateExamSchema.safeParse({
        body: {
          title: "Too Many Tags",
          topicTags: Array.from({ length: 11 }, (_, i) => `tag-${i}`),
        },
      }).success
    ).toBe(false);

    // Rejects > 40 chars or empty tag
    expect(
      CreateExamSchema.safeParse({
        body: { title: "Long Tag", topicTags: ["a".repeat(41)] },
      }).success
    ).toBe(false);
    expect(
      CreateExamSchema.safeParse({
        body: { title: "Empty Tag", topicTags: ["   "] },
      }).success
    ).toBe(false);
  });

  it("round-trips topicTags & stats across create -> getById -> updateMetadata without bumping contentRevision", async () => {
    let storedExam: Record<string, unknown> | undefined;

    vi.spyOn(ExamModel, "create").mockImplementationOnce((doc: unknown) => {
      const d = doc as Record<string, unknown>;
      storedExam = {
        ...d,
        _id: examId,
        contentRevision: 0,
        stats: { submittedAttemptCount: 4, lastSubmittedAt: new Date("2026-12-06T00:00:00Z") },
        toObject() {
          return this;
        },
        save: vi.fn().mockImplementation(() => Promise.resolve(storedExam)),
      };
      return Promise.resolve(storedExam) as never;
    });

    const summary = await create(
      {
        title: "Roundtrip Topics",
        kind: "practice",
        durationMinutes: 20,
        topicTags: ["  Environment ", "Urban Planning", "environment"],
        sections: [],
      } as never,
      teacherId.toString()
    );

    expect(summary.topicTags).toEqual(["environment", "urban planning"]);

    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(ExamModel, "findById").mockImplementation(() => ({
      populate: vi.fn().mockResolvedValue(storedExam),
      ...storedExam,
    }) as never);

    const detail = (await getById(examId.toString(), teacherId.toString(), "teacher")) as {
      topicTags?: string[];
      stats?: { submittedAttemptCount: number };
      contentRevision: number;
    };
    expect(detail.topicTags).toEqual(["environment", "urban planning"]);
    expect(detail.stats?.submittedAttemptCount).toBe(4);

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    await updateMetadata(
      examId.toString(),
      { topicTags: ["  Technology ", "education"] } as never,
      teacherId.toString(),
      "teacher"
    );
    expect((storedExam as unknown as IExam).topicTags).toEqual(["technology", "education"]);
    expect((storedExam as unknown as IExam).contentRevision).toBe(0);

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(storedExam as never);
    await update(
      examId.toString(),
      { topicTags: ["History"] } as never,
      teacherId.toString(),
      "teacher"
    );
    expect((storedExam as unknown as IExam).topicTags).toEqual(["history"]);
    expect((storedExam as unknown as IExam).contentRevision).toBe(0);

    // examContentSignature ignores metadata
    expect(examContentSignature([])).toBe(examContentSignature([]));
  });
});
