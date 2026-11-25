import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import { ExamModel } from "../exams/exam.model.js";
import { AttemptModel } from "./attempt.model.js";
import { autosaveAnswers, submitAttempt } from "./attempt.service.js";

interface StoredAnswer {
  questionId: mongoose.Types.ObjectId;
  value: string;
  savedAt: Date;
}

/** Build a lightweight (non-Mongoose) attempt document for the service mocks. */
function makeAttempt(overrides: Record<string, unknown> = {}) {
  const studentId = new mongoose.Types.ObjectId().toString();
  return {
    _id: new mongoose.Types.ObjectId(),
    studentId,
    examId: new mongoose.Types.ObjectId(),
    status: "in_progress",
    expiresAt: new Date(Date.now() + 600_000),
    answers: [] as StoredAnswer[],
    scores: {},
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("autosaveAnswers (quá trình thi)", () => {
  it("lưu đáp án mới nguyên tử qua findOneAndUpdate pipeline và trả về thời gian còn lại", async () => {
    const attempt = makeAttempt();
    const q1 = new mongoose.Types.ObjectId().toString();
    const q2 = new mongoose.Types.ObjectId().toString();

    const updateSpy = vi
      .spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ expiresAt: attempt.expiresAt } as never);

    const result = await autosaveAnswers(attempt._id.toString(), attempt.studentId, [
      { questionId: q1, value: "hello" },
      { questionId: q2, value: "world" },
    ]);

    expect(result.savedCount).toBe(2);
    expect(result.serverRemainingSeconds).toBeGreaterThan(0);
    expect(attempt.save).not.toHaveBeenCalled();

    const [filter, pipeline, options] = updateSpy.mock.calls[0] as [
      Record<string, unknown>,
      Array<Record<string, unknown>>,
      Record<string, unknown>,
    ];
    expect(filter.status).toBe("in_progress");
    expect(filter.isSubmitting).toEqual({ $ne: true });
    expect(options.updatePipeline).toBe(true);
    expect(Array.isArray(pipeline)).toBe(true);
  });

  it("chống ghi đè khi 2 autosave đồng thời cập nhật 2 câu khác nhau ($filter + $concatArrays)", async () => {
    const attempt = makeAttempt();
    const q1 = new mongoose.Types.ObjectId().toString();
    const q2 = new mongoose.Types.ObjectId().toString();
    const stored: StoredAnswer[] = [];

    vi.spyOn(AttemptModel, "findOneAndUpdate").mockImplementation(
      (_filter: unknown, pipeline: unknown) => {
        const stage = (pipeline as Array<{ $set: { answers: { $concatArrays: [unknown, StoredAnswer[]] } } }>)[0];
        const incoming = stage.$set.answers.$concatArrays[1];
        const incomingIds = new Set(incoming.map((a) => a.questionId.toString()));
        const kept = stored.filter((a) => !incomingIds.has(a.questionId.toString()));
        stored.splice(0, stored.length, ...kept, ...incoming);
        return Promise.resolve({ expiresAt: attempt.expiresAt }) as never;
      }
    );

    await Promise.all([
      autosaveAnswers(attempt._id.toString(), attempt.studentId, [
        { questionId: q1, value: "A" },
      ]),
      autosaveAnswers(attempt._id.toString(), attempt.studentId, [
        { questionId: q2, value: "B" },
      ]),
    ]);

    expect(stored).toHaveLength(2);
    expect(stored.find((a) => a.questionId.toString() === q1)?.value).toBe("A");
    expect(stored.find((a) => a.questionId.toString() === q2)?.value).toBe("B");

    // Idempotent overwrite on same question
    await autosaveAnswers(attempt._id.toString(), attempt.studentId, [
      { questionId: q1, value: "A-updated" },
    ]);
    expect(stored).toHaveLength(2);
    expect(stored.find((a) => a.questionId.toString() === q1)?.value).toBe("A-updated");
  });

  it("từ chối EXAM_ALREADY_SUBMITTED khi bài đã nộp hoặc đang nộp (isSubmitting)", async () => {
    const q1 = new mongoose.Types.ObjectId().toString();
    const submitted = makeAttempt({ status: "submitted" });
    vi.spyOn(AttemptModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce(submitted as never);

    await expect(
      autosaveAnswers(submitted._id.toString(), submitted.studentId, [
        { questionId: q1, value: "x" },
      ])
    ).rejects.toMatchObject({ errorCode: "EXAM_ALREADY_SUBMITTED" });

    const submitting = makeAttempt({ status: "in_progress", isSubmitting: true });
    vi.spyOn(AttemptModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce(submitting as never);

    await expect(
      autosaveAnswers(submitting._id.toString(), submitting.studentId, [
        { questionId: q1, value: "x" },
      ])
    ).rejects.toMatchObject({ errorCode: "EXAM_ALREADY_SUBMITTED" });
  });

  it("từ chối EXAM_EXPIRED khi đã quá thời gian ân hạn", async () => {
    const q1 = new mongoose.Types.ObjectId().toString();
    const attempt = makeAttempt({
      expiresAt: new Date(Date.now() - (EXAM_GRACE_PERIOD_SECONDS + 30) * 1000),
    });
    vi.spyOn(AttemptModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce(attempt as never);

    await expect(
      autosaveAnswers(attempt._id.toString(), attempt.studentId, [
        { questionId: q1, value: "too late" },
      ])
    ).rejects.toMatchObject({ errorCode: "EXAM_EXPIRED" });
  });

  it("vẫn lưu được trong khoảng ân hạn (vừa hết giờ nhưng chưa quá 15s)", async () => {
    const q1 = new mongoose.Types.ObjectId().toString();
    const attempt = makeAttempt({ expiresAt: new Date(Date.now() - 5_000) });
    vi.spyOn(AttemptModel, "findOneAndUpdate").mockResolvedValueOnce({
      expiresAt: attempt.expiresAt,
    } as never);

    const result = await autosaveAnswers(attempt._id.toString(), attempt.studentId, [
      { questionId: q1, value: "late but allowed" },
    ]);

    expect(result.savedCount).toBe(1);
    expect(result.serverRemainingSeconds).toBe(0);
  });

  it("từ chối VALIDATION_ERROR khi questionId hoặc attemptId không phải ObjectId 24-hex", async () => {
    const attempt = makeAttempt();

    await expect(
      autosaveAnswers(attempt._id.toString(), attempt.studentId, [
        { questionId: "q-1", value: "invalid" },
      ])
    ).rejects.toMatchObject({ errorCode: "VALIDATION_ERROR" });

    await expect(
      autosaveAnswers("not-object-id", attempt.studentId, [])
    ).rejects.toMatchObject({ errorCode: "VALIDATION_ERROR" });
  });

  it("chặn học sinh autosave bài của người khác (ATTEMPT_NOT_OWNED)", async () => {
    const attempt = makeAttempt();
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce(attempt as never);

    await expect(
      autosaveAnswers(attempt._id.toString(), new mongoose.Types.ObjectId().toString(), [])
    ).rejects.toMatchObject({ errorCode: "ATTEMPT_NOT_OWNED" });
  });
});

describe("submitAttempt lifecycle", () => {
  it("nộp trong thời gian làm bài → claim isSubmitting rồi chấm điểm và chuyển status submitted", async () => {
    const attempt = makeAttempt();
    vi.spyOn(AttemptModel, "findById").mockResolvedValue(attempt as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        toObject: () => ({ _id: attempt.examId, sections: [] }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        ...attempt,
        isSubmitting: true,
      } as never)
      .mockResolvedValueOnce({
        _id: attempt._id,
        status: "submitted",
        submittedAt: new Date(),
        scores: {},
      } as never);

    const result = await submitAttempt(attempt._id.toString(), attempt.studentId);

    expect(result.status).toBe("submitted");
    expect(AttemptModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it("từ chối EXAM_ALREADY_SUBMITTED khi nộp lại", async () => {
    const attempt = makeAttempt({ status: "submitted" });
    vi.spyOn(AttemptModel, "findById").mockResolvedValue(attempt as never);

    await expect(submitAttempt(attempt._id.toString(), attempt.studentId)).rejects.toMatchObject(
      { errorCode: "EXAM_ALREADY_SUBMITTED" }
    );
  });
});
