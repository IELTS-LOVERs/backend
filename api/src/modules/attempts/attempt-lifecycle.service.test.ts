import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { UserModel } from "../users/user.model.js";
import { AttemptModel } from "./attempt.model.js";
import {
  finalizeAttempt,
  getAttemptExam,
  getAttemptForRecovery,
  getAttemptRevision,
  startAttempt,
  submitAttempt,
} from "./attempt-lifecycle.service.js";

function makeExamWithQuestion(questionId: mongoose.Types.ObjectId) {
  return {
    _id: new mongoose.Types.ObjectId().toString(),
    sections: [
      {
        skill: "listening",
        questionGroups: [
          {
            groupType: "short_answer",
            config: {},
            questions: [
              {
                _id: questionId,
                questionNumber: 1,
                prompt: "City?",
                acceptedAnswers: ["london"],
                points: 2,
                explanation: "capital of the UK",
              },
            ],
          },
        ],
      },
    ],
  };
}

beforeEach(() => {
  vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("startAttempt guards", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();
  const assignmentId = new mongoose.Types.ObjectId().toString();

  it("throws BadRequestError (EXAM_NOT_OPENED) when current time is before openAt", async () => {
    const futureOpenAt = new Date(Date.now() + 3_600_000);
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      openAt: futureOpenAt,
    } as never);

    await expect(startAttempt(studentId, examId)).rejects.toThrow(BadRequestError);
  });

  it("throws BadRequestError (EXAM_CLOSED) when current time is after closeAt", async () => {
    const pastCloseAt = new Date(Date.now() - 3_600_000);
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      closeAt: pastCloseAt,
    } as never);

    await expect(startAttempt(studentId, examId)).rejects.toThrow(BadRequestError);
  });

  it("throws BadRequestError (ASSIGNMENT_MAX_ATTEMPTS_REACHED) when the student used all attempts", async () => {
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
    } as never);
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      status: "active",
      examId,
      maxAttempts: 1,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    await expect(startAttempt(studentId, examId, assignmentId)).rejects.toThrow(BadRequestError);
  });

  it("throws ASSIGNMENT_REQUIRED when flag enabled and no assignmentId is given", async () => {
    const original = env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT;
    env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT = true;

    try {
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
        _id: examId,
        status: "published",
      } as never);

      await expect(startAttempt(studentId, examId)).rejects.toThrow(/bài tập được giao/);
    } finally {
      env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT = original;
    }
  });

  it("rejects assignment deadline passed, non-matching studentId, and non-member classId", async () => {
    vi.spyOn(ExamModel, "findById").mockResolvedValue({
      _id: examId,
      status: "published",
      kind: "mock",
      durationMinutes: 60,
    } as never);

    // 1. studentId mismatch
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      status: "active",
      examId,
      maxAttempts: 2,
      studentId: new mongoose.Types.ObjectId(),
    } as never);
    await expect(startAttempt(studentId, examId, assignmentId)).rejects.toThrow(ForbiddenError);

    // 2. classId non-member
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      status: "active",
      examId,
      maxAttempts: 2,
      classId: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
    await expect(startAttempt(studentId, examId, assignmentId)).rejects.toThrow(ForbiddenError);

    // 3. deadline passed
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      status: "active",
      examId,
      maxAttempts: 2,
      deadline: new Date(Date.now() - 60_000),
    } as never);
    await expect(startAttempt(studentId, examId, assignmentId)).rejects.toMatchObject({
      errorCode: "ASSIGNMENT_DEADLINE_PASSED",
    });
  });

  it("throws ConflictError (SUBMISSION_IN_PROGRESS) when an existing attempt is currently submitting", async () => {
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: examId,
        status: "published",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: examId,
          title: "Mock",
          durationMinutes: 60,
          sections: [],
        }),
      } as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      isSubmitting: true,
    } as never);

    await expect(startAttempt(studentId, examId)).rejects.toMatchObject({
      errorCode: "SUBMISSION_IN_PROGRESS",
    });
  });

  it("shuffles questionOrder when assignment.shuffleQuestions is enabled", async () => {
    const q1 = new mongoose.Types.ObjectId();
    const q2 = new mongoose.Types.ObjectId();
    const q3 = new mongoose.Types.ObjectId();

    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: examId,
        status: "published",
        kind: "mock",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: examId,
          title: "Shuffle Mock",
          durationMinutes: 60,
          sections: [
            {
              skill: "reading",
              part: 1,
              questionGroups: [
                {
                  groupType: "short_answer",
                  config: {},
                  questions: [
                    { _id: q1, questionNumber: 1, prompt: "Q1", points: 1 },
                    { _id: q2, questionNumber: 2, prompt: "Q2", points: 1 },
                    { _id: q3, questionNumber: 3, prompt: "Q3", points: 1 },
                  ],
                },
              ],
            },
          ],
        }),
      } as never);
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      status: "active",
      examId,
      maxAttempts: 2,
      shuffleQuestions: true,
    } as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValue(null as never);

    let capturedOrder: string[] = [];
    vi.spyOn(AttemptModel, "create").mockImplementationOnce((payload: unknown) => {
      capturedOrder = (payload as { questionOrder: string[] }).questionOrder;
      return Promise.resolve({
        _id: new mongoose.Types.ObjectId(),
        examId: new mongoose.Types.ObjectId(examId),
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        status: "in_progress",
        questionOrder: capturedOrder,
      }) as never;
    });

    await startAttempt(studentId, examId, assignmentId);
    expect(capturedOrder).toHaveLength(3);
    expect([...capturedOrder].sort()).toEqual(
      [q1.toString(), q2.toString(), q3.toString()].sort()
    );
  });
});

describe("auto-finalize when expired", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();
  const attemptId = new mongoose.Types.ObjectId().toString();
  const expiredAt = new Date(Date.now() - 100_000);

  it("auto-finalizes expired attempt on submit without throwing 403", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId,
      examId,
      status: "in_progress",
      expiresAt: expiredAt,
      answers: [],
      scores: {},
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockResolvedValue(mockAttempt as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        toObject: () => ({
          _id: examId,
          sections: [],
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...mockAttempt, isSubmitting: true } as never)
      .mockResolvedValueOnce({
        _id: attemptId,
        status: "expired",
        submittedAt: expiredAt,
        scores: {},
      } as never);

    const result = await submitAttempt(attemptId, studentId);
    expect(result.status).toBe("expired");
    expect(result.message).toBeDefined();
    expect(result.submittedAt).toEqual(expiredAt);
  });

  it("auto-finalizes expired attempt on getAttemptForRecovery when remainingSeconds <= 0", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId,
      examId,
      status: "in_progress",
      expiresAt: expiredAt,
      answers: [],
      scores: {},
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockResolvedValue(mockAttempt as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        toObject: () => ({
          _id: examId,
          sections: [],
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...mockAttempt, isSubmitting: true } as never)
      .mockResolvedValueOnce({
        _id: attemptId,
        status: "expired",
        submittedAt: expiredAt,
        scores: {},
      } as never);

    const result = await getAttemptForRecovery(attemptId, studentId);
    expect(result.status).toBe("expired");
    expect(result.remainingSeconds).toBe(0);
  });
});

describe("BUG-03 assignment requirement flag", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();

  it("throws ASSIGNMENT_REQUIRED when the env flag is enabled and no assignmentId is given", async () => {
    const original = env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT;
    env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT = true;

    try {
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
        _id: examId,
        status: "published",
      } as never);

      await expect(startAttempt(studentId, examId)).rejects.toThrow(BadRequestError);
    } finally {
      env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT = original;
    }
  });

  it("allows starting without assignmentId when the flag is disabled (default)", async () => {
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: examId,
        status: "published",
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          toObject: () => ({ _id: examId, title: "T", sections: [] }),
        }),
      } as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(examId),
      examId: new mongoose.Types.ObjectId(examId),
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      status: "in_progress",
    } as never);

    const result = await startAttempt(studentId, examId);
    expect(result.attemptId).toBeDefined();
  });
});

describe("startAttempt assignment preference (FIX-12)", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();
  const assignmentId = new mongoose.Types.ObjectId().toString();

  function mockExamLookups() {
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: examId,
        status: "published",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          toObject: () => ({ _id: examId, title: "T", durationMinutes: 60, sections: [] }),
        }),
      } as never);
  }

  function mockAssignment() {
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentId,
      status: "active",
      examId,
      maxAttempts: 2,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
  }

  it("returns the attempt already bound to the assignment", async () => {
    mockExamLookups();
    mockAssignment();

    const boundAttempt = {
      _id: new mongoose.Types.ObjectId(),
      examId,
      assignmentId,
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      status: "in_progress",
      questionOrder: [],
    };
    const findOneSpy = vi
      .spyOn(AttemptModel, "findOne")
      .mockResolvedValueOnce(boundAttempt as never);

    const result = await startAttempt(studentId, examId, assignmentId);

    expect(result.attemptId).toBe(boundAttempt._id.toString());
    expect(findOneSpy.mock.calls[0][0]).toMatchObject({
      studentId,
      assignmentId,
      status: "in_progress",
    });
  });

  it("attaches the assignment to an existing free attempt", async () => {
    mockExamLookups();
    mockAssignment();

    const freeAttempt = {
      _id: new mongoose.Types.ObjectId(),
      examId,
      assignmentId: undefined as unknown as mongoose.Types.ObjectId,
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      status: "in_progress",
      questionOrder: [],
      save: vi.fn().mockResolvedValue(undefined),
    };

    vi.spyOn(AttemptModel, "findOne")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(freeAttempt as never);

    const result = await startAttempt(studentId, examId, assignmentId);

    expect(result.attemptId).toBe(freeAttempt._id.toString());
    expect(freeAttempt.assignmentId?.toString()).toBe(assignmentId);
    expect(freeAttempt.save).toHaveBeenCalled();
  });
});

describe("Practice start, scoring, and finalizeAttempt", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();

  it("allows starting practice exam without assignmentId", async () => {
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: examId,
        kind: "practice",
        status: "published",
        durationMinutes: 20,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: examId,
          kind: "practice",
          durationMinutes: 20,
          sections: [
            {
              skill: "reading",
              part: 1,
              questionGroups: [],
            },
          ],
          toObject: () => ({ _id: examId, title: "Practice", sections: [] }),
        }),
      } as never);

    vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(null);

    let createdAttemptData: unknown;
    vi.spyOn(AttemptModel, "create").mockImplementationOnce((data: unknown) => {
      createdAttemptData = data;
      return {
        _id: new mongoose.Types.ObjectId(),
        examId,
        studentId,
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 20 * 60 * 1000),
        status: "in_progress",
        examKind: "practice",
        skills: ["reading"],
        questionCount: 0,
      } as never;
    });

    const result = await startAttempt(studentId, examId);
    expect(result.status).toBe("in_progress");
    expect(createdAttemptData).toMatchObject({
      examKind: "practice",
      skills: ["reading"],
    });
  });

  it("finalizes practice in raw mode without computing band score", async () => {
    const qId = new mongoose.Types.ObjectId();
    const attempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      status: "in_progress",
      answers: [{ questionId: qId, value: "answer1" }],
      scores: {},
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: examId,
        kind: "practice",
        scoringMode: "raw",
        toObject: () => ({
          _id: examId,
          title: "Practice",
          sections: [
            {
              skill: "reading",
              questionGroups: [
                {
                  groupType: "short_answer",
                  questions: [
                    {
                      _id: qId,
                      questionNumber: 1,
                      acceptedAnswers: ["answer1"],
                      points: 1,
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    } as never);

    let savedScores: unknown;
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...attempt, isSubmitting: true } as never)
      .mockImplementationOnce((_filter: unknown, update: unknown) => {
        savedScores = (update as { $set: { scores: unknown } }).$set.scores;
        return {
          _id: attempt._id,
          status: "submitted",
          scores: savedScores,
        } as never;
      });

    const result = await finalizeAttempt(attempt as never, new Date());
    expect(result.status).toBe("submitted");
    expect(savedScores).toMatchObject({
      readingRaw: 1,
    });
    expect((savedScores as { readingBand?: number }).readingBand).toBeUndefined();
    expect((savedScores as { overallBand?: number }).overallBand).toBeUndefined();
  });

  it("forces raw scoring for practice even with legacy scoringMode=band", async () => {
    const qId = new mongoose.Types.ObjectId();
    const attempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      status: "in_progress",
      answers: [{ questionId: qId, value: "answer1" }],
      scores: {},
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: examId,
        kind: "practice",
        scoringMode: "band",
        toObject: () => ({
          _id: examId,
          title: "Practice 40",
          sections: [
            {
              skill: "reading",
              questionGroups: [
                {
                  groupType: "short_answer",
                  questions: [
                    {
                      _id: qId,
                      questionNumber: 1,
                      acceptedAnswers: ["answer1"],
                      points: 1,
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    } as never);

    let savedScores: unknown;
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...attempt, isSubmitting: true } as never)
      .mockImplementationOnce((_filter: unknown, update: unknown) => {
        savedScores = (update as { $set: { scores: unknown } }).$set.scores;
        return {
          _id: attempt._id,
          status: "submitted",
          scores: savedScores,
        } as never;
      });

    const result = await finalizeAttempt(attempt as never, new Date());
    expect(result.status).toBe("submitted");
    expect(savedScores).toMatchObject({
      readingRaw: 1,
    });
    expect((savedScores as { readingBand?: number }).readingBand).toBeUndefined();
    expect((savedScores as { overallBand?: number }).overallBand).toBeUndefined();
  });

  it("finalizeAttempt writes the snapshot and recalculated totals", async () => {
    const questionId = new mongoose.Types.ObjectId();
    const attempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(),
      status: "in_progress",
      answers: [{ questionId, value: "london" }],
      scores: {},
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attempt.examId,
        kind: "practice",
        scoringMode: "raw",
        contentRevision: 2,
        toObject: () => makeExamWithQuestion(questionId),
      }),
    } as never);

    let savedSet: Record<string, unknown> = {};
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...attempt, isSubmitting: true } as never)
      .mockImplementationOnce((_filter: unknown, update: unknown) => {
        savedSet = (update as { $set: Record<string, unknown> }).$set;
        return {
          _id: attempt._id,
          status: "submitted",
          scores: savedSet.scores,
          resultDetails: savedSet.resultDetails,
          questionCount: savedSet.questionCount,
          totalPoints: savedSet.totalPoints,
        } as never;
      });

    await finalizeAttempt(attempt as never, new Date());

    const details = savedSet.resultDetails as Array<Record<string, unknown>>;
    expect(details).toHaveLength(1);
    expect(details[0]).toMatchObject({
      studentAnswer: "london",
      acceptedAnswers: ["london"],
      isCorrect: true,
    });
    expect(savedSet.questionCount).toBe(1);
    expect(savedSet.totalPoints).toBe(2);
  });
});

describe("getAttemptRevision & getAttemptExam", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("getAttemptRevision returns the live content revision via select().lean()", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const examId = new mongoose.Types.ObjectId();
    const expiresAt = new Date(Date.now() + 120_000);

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      status: "in_progress",
      expiresAt,
    } as never);
    const leanMock = vi.fn().mockResolvedValue({ contentRevision: 7 });
    const selectMock = vi.fn().mockReturnValue({ lean: leanMock });
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: selectMock,
    } as never);

    const result = await getAttemptRevision(attemptId, studentId);

    expect(selectMock).toHaveBeenCalledWith("contentRevision");
    expect(leanMock).toHaveBeenCalled();
    expect(result.revision).toBe(7);
    expect(result.status).toBe("in_progress");
    expect(result.remainingSeconds).toBeGreaterThan(0);
  });

  it("getAttemptRevision throws NotFoundError when exam is missing", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId: new mongoose.Types.ObjectId(),
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(null),
      }),
    } as never);

    await expect(getAttemptRevision(attemptId, studentId)).rejects.toThrow(NotFoundError);
  });

  it("getAttemptExam returns synced exam content for in-progress attempt and rejects submitted attempts", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const examId = new mongoose.Types.ObjectId();
    const updatedAt = new Date("2026-11-25T10:00:00.000Z");

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      status: "in_progress",
      expiresAt: new Date(Date.now() + 120_000),
      questionOrder: [],
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: examId,
        title: "Synced Exam",
        kind: "mock",
        durationMinutes: 60,
        contentRevision: 4,
        updatedAt,
        sections: [],
      }),
    } as never);

    const examResult = await getAttemptExam(attemptId, studentId);
    expect(examResult.revision).toBe(4);
    expect(examResult.updatedAt).toEqual(updatedAt);
    expect(examResult.remainingSeconds).toBeGreaterThan(0);
    expect(examResult.exam.title).toBe("Synced Exam");

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      status: "submitted",
      expiresAt: new Date(Date.now() + 120_000),
    } as never);
    await expect(getAttemptExam(attemptId, studentId)).rejects.toMatchObject({
      errorCode: "EXAM_ALREADY_SUBMITTED",
    });
  });
});

describe("YouPass Free vs Premium practice gating (startAttempt)", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();
  const prevPremiumFlag = env.ENABLE_PREMIUM_TIERS;

  beforeEach(() => {
    env.ENABLE_PREMIUM_TIERS = true;
  });

  afterEach(() => {
    env.ENABLE_PREMIUM_TIERS = prevPremiumFlag;
  });

  it("blocks a free student from starting a premium practice exam or premium mode (403 PREMIUM_REQUIRED)", async () => {
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "practice",
      isPremium: true,
      durationMinutes: 20,
    } as never);

    await expect(
      startAttempt(studentId, examId, undefined, undefined, {
        role: "student",
        accountTier: "free",
      })
    ).rejects.toThrow(ForbiddenError);

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "practice",
      isPremium: false,
      durationMinutes: 20,
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({ role: "student", accountTier: "free" }),
      }),
    } as never);

    await expect(
      startAttempt(studentId, examId, undefined, "premium")
    ).rejects.toThrow(/Premium/);
  });

  it("blocks free student when exam belongs to a premium collection and allows assigned homework", async () => {
    const parentColId = new mongoose.Types.ObjectId();
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "practice",
      isPremium: false,
      curriculum: { collectionName: "Cam Plus" },
      durationMinutes: 20,
    } as never);
    vi.spyOn(CollectionModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: parentColId, name: "Cam Plus", parentId: null, isPremium: true },
      ]),
    } as never);

    await expect(
      startAttempt(studentId, examId, undefined, "free", {
        role: "student",
        accountTier: "free",
      })
    ).rejects.toThrow(ForbiddenError);

    const assignmentId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "practice",
        isPremium: true,
        durationMinutes: 20,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Homework",
          durationMinutes: 20,
          sections: [],
        }),
      } as never);
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(assignmentId),
      status: "active",
      examId: new mongoose.Types.ObjectId(examId),
      maxAttempts: 3,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValue(null as never);
    vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      examId: new mongoose.Types.ObjectId(examId),
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      status: "in_progress",
      questionOrder: [],
    } as never);

    const res = await startAttempt(studentId, examId, assignmentId, undefined, {
      role: "student",
      accountTier: "free",
    });
    expect(res.attemptId).toBeDefined();
  });

  it("bypasses Free vs Premium gating when ENABLE_PREMIUM_TIERS is false", async () => {
    env.ENABLE_PREMIUM_TIERS = false;

    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "practice",
        isPremium: true,
        durationMinutes: 20,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Premium Exam",
          durationMinutes: 20,
          sections: [],
        }),
      } as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      examId: new mongoose.Types.ObjectId(examId),
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      status: "in_progress",
      questionOrder: [],
    } as never);

    const startRes = await startAttempt(studentId, examId, undefined, "premium", {
      role: "student",
      accountTier: "free",
    });
    expect(startRes.attemptId).toBeDefined();
  });
});

describe("Concurrency claim/rollback, BE-HIGH-03/10 & E11000 recovery", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();

  it("finalizeAttempt grades fresh answers from atomic claim and rolls back isSubmitting on error (BE-CRIT-01)", async () => {
    const qId = new mongoose.Types.ObjectId();
    const staleAttempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      status: "in_progress",
      answers: [],
      scores: {},
    };

    const examObj = {
      _id: staleAttempt.examId,
      kind: "practice",
      scoringMode: "raw",
      toObject: () => ({
        _id: staleAttempt.examId,
        sections: [
          {
            skill: "reading",
            questionGroups: [
              {
                groupType: "short_answer",
                questions: [
                  { _id: qId, questionNumber: 1, acceptedAnswers: ["fresh"], points: 1 },
                ],
              },
            ],
          },
        ],
      }),
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(examObj),
    } as never);

    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        ...staleAttempt,
        isSubmitting: true,
        answers: [{ questionId: qId, value: "fresh", savedAt: new Date() }],
      } as never)
      .mockImplementationOnce((_filter: unknown, update: unknown) => {
        const set = (update as { $set: Record<string, unknown> }).$set;
        return Promise.resolve({
          _id: staleAttempt._id,
          status: set.status,
          scores: set.scores,
          resultDetails: set.resultDetails,
          questionCount: set.questionCount,
          totalPoints: set.totalPoints,
        }) as never;
      });

    const result = await finalizeAttempt(staleAttempt as never, new Date());
    expect(result.scores.readingRaw).toBe(1);

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(examObj),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...staleAttempt, isSubmitting: true } as never)
      .mockRejectedValueOnce(new Error("DB write failed"));
    const rollbackSpy = vi
      .spyOn(AttemptModel, "updateOne")
      .mockResolvedValueOnce({ acknowledged: true } as never);

    await expect(
      finalizeAttempt(staleAttempt as never, new Date())
    ).rejects.toThrow("DB write failed");
    expect(rollbackSpy).toHaveBeenCalledWith(
      expect.objectContaining({ _id: staleAttempt._id, isSubmitting: true }),
      { $set: { isSubmitting: false } }
    );
  });

  it("logs a warning if rollback fails in finalizeAttempt while still propagating the primary error", async () => {
    const staleAttempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      status: "in_progress",
      answers: [],
      scores: {},
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: staleAttempt.examId,
        sections: [],
      }),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...staleAttempt, isSubmitting: true } as never)
      .mockRejectedValueOnce(new Error("Primary failure"));
    vi.spyOn(AttemptModel, "updateOne").mockRejectedValueOnce(
      new Error("Rollback failure")
    );
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await expect(
      finalizeAttempt(staleAttempt as never, new Date())
    ).rejects.toThrow("Primary failure");
    expect(warnSpy).toHaveBeenCalledWith(
      "attempt.submit_lock_rollback_failed",
      expect.objectContaining({
        attemptId: staleAttempt._id.toString(),
        error: "Rollback failure",
      })
    );
  });

  it("excludes writing from startAttempt questionCount/totalPoints (BE-HIGH-10)", async () => {
    const readingQ = { _id: new mongoose.Types.ObjectId(), questionNumber: 1, points: 2 };
    const writingQ = { _id: new mongoose.Types.ObjectId(), questionNumber: 1, points: 1 };

    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "practice",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Mixed",
          kind: "practice",
          durationMinutes: 60,
          sections: [
            { skill: "reading", part: 1, questionGroups: [{ groupType: "short_answer", questions: [readingQ] }] },
            { skill: "writing", part: 1, questionGroups: [{ groupType: "writing_task_1", questions: [writingQ] }] },
          ],
          toObject: () => ({
            _id: new mongoose.Types.ObjectId(examId),
            title: "Mixed",
            sections: [],
          }),
        }),
      } as never);

    vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(null as never);
    let createdDoc: Record<string, unknown> | undefined;
    vi.spyOn(AttemptModel, "create").mockImplementationOnce((doc: unknown) => {
      createdDoc = doc as Record<string, unknown>;
      return Promise.resolve({
        _id: new mongoose.Types.ObjectId(),
        examId: new mongoose.Types.ObjectId(examId),
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        status: "in_progress",
        questionOrder: [],
      }) as never;
    });

    await startAttempt(studentId, examId);
    expect(createdDoc?.questionCount).toBe(1);
    expect(createdDoc?.totalPoints).toBe(2);
  });

  it("enforces isPremium for mock exams, auto-finalizes expired active attempts, and rejects assignment conflicts (BE-HIGH-03)", async () => {
    const prevPremium = env.ENABLE_PREMIUM_TIERS;
    env.ENABLE_PREMIUM_TIERS = true;
    try {
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "mock",
        isPremium: true,
        durationMinutes: 60,
      } as never);

      await expect(
        startAttempt(studentId, examId, undefined, undefined, {
          role: "student",
          accountTier: "free",
        })
      ).rejects.toThrow(ForbiddenError);
    } finally {
      env.ENABLE_PREMIUM_TIERS = prevPremium;
    }

    const assignA = new mongoose.Types.ObjectId().toString();
    const assignB = new mongoose.Types.ObjectId().toString();
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "mock",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Mock",
          durationMinutes: 60,
          sections: [],
          toObject: () => ({ _id: examId, title: "Mock", sections: [] }),
        }),
      } as never);
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(assignB),
      status: "active",
      examId,
      maxAttempts: 2,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "findOne")
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: new mongoose.Types.ObjectId(assignA),
        status: "in_progress",
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

    await expect(startAttempt(studentId, examId, assignB)).rejects.toThrow(ConflictError);

    const expiredAttempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      assignmentId: new mongoose.Types.ObjectId(assignA),
      status: "in_progress",
      expiresAt: new Date(Date.now() - 120_000),
      answers: [],
      scores: {},
    };
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "mock",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Mock",
          durationMinutes: 60,
          sections: [],
          toObject: () => ({ _id: examId, title: "Mock", sections: [] }),
        }),
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Mock",
          durationMinutes: 60,
          sections: [],
          toObject: () => ({ _id: examId, title: "Mock", sections: [] }),
        }),
      } as never);
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(assignA),
      status: "active",
      examId,
      maxAttempts: 1,
    } as never).mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue({}) }),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments")
      .mockResolvedValueOnce(0 as never)
      .mockResolvedValueOnce(1 as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(expiredAttempt as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...expiredAttempt, isSubmitting: true } as never)
      .mockResolvedValueOnce({
        ...expiredAttempt,
        status: "expired",
        submittedAt: expiredAttempt.expiresAt,
        scores: {},
      } as never);

    await expect(startAttempt(studentId, examId, assignA)).rejects.toMatchObject({
      errorCode: "ASSIGNMENT_MAX_ATTEMPTS_REACHED",
    });
  });

  it("rejects with ATTEMPT_ASSIGNMENT_CONFLICT when duplicate-key recovery finds another assignment's attempt", async () => {
    const assignA = new mongoose.Types.ObjectId();
    const assignB = new mongoose.Types.ObjectId().toString();

    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "mock",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Mock",
          durationMinutes: 60,
          sections: [],
          toObject: () => ({ _id: examId, title: "Mock", sections: [] }),
        }),
      } as never);
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(assignB),
      status: "active",
      examId,
      maxAttempts: 2,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "findOne")
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: assignA,
        status: "in_progress",
        expiresAt: new Date(Date.now() + 60_000),
      } as never);
    vi.spyOn(AttemptModel, "create").mockRejectedValueOnce({ code: 11000 });

    await expect(startAttempt(studentId, examId, assignB)).rejects.toMatchObject({
      errorCode: "ATTEMPT_ASSIGNMENT_CONFLICT",
    });
  });

  it("finalizeAttempt handles undefined scores safely on synthetic/lean objects", async () => {
    const qId = new mongoose.Types.ObjectId();
    const syntheticAttempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      status: "in_progress" as const,
      answers: [{ questionId: qId, value: "london", savedAt: new Date() }],
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(examId),
        title: "Practice",
        kind: "practice",
        durationMinutes: 30,
        sections: [
          {
            skill: "reading",
            part: 1,
            questionGroups: [
              {
                groupType: "short_answer",
                config: {},
                questions: [
                  {
                    _id: qId,
                    questionNumber: 1,
                    prompt: "City?",
                    acceptedAnswers: ["london"],
                    points: 1,
                  },
                ],
              },
            ],
          },
        ],
        toObject() {
          return this;
        },
      }),
    } as never);

    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        ...syntheticAttempt,
        isSubmitting: true,
      } as never)
      .mockResolvedValueOnce({
        ...syntheticAttempt,
        status: "submitted",
        submittedAt: new Date(),
        scores: { readingRaw: 1 },
      } as never);

    const res = await finalizeAttempt(syntheticAttempt as never, new Date());
    expect(res.status).toBe("submitted");
    expect(res.scores.readingRaw).toBe(1);
  });

  it("attaches assignmentDoc._id and saves concurrent free attempt during E11000 recovery (T2-2D)", async () => {
    const assignmentObjId = new mongoose.Types.ObjectId();
    const concurrentSave = vi.fn().mockResolvedValue(undefined);
    const concurrentAttempt = {
      _id: new mongoose.Types.ObjectId(),
      examId: new mongoose.Types.ObjectId(examId),
      assignmentId: undefined as mongoose.Types.ObjectId | undefined,
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
      questionOrder: [],
      save: concurrentSave,
    };

    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(examId),
        status: "published",
        kind: "mock",
        durationMinutes: 60,
      } as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Mock",
          durationMinutes: 60,
          contentRevision: 2,
          sections: [],
          toObject: () => ({ _id: examId, title: "Mock", sections: [] }),
        }),
      } as never);
    vi.spyOn(AssignmentModel, "findById").mockResolvedValueOnce({
      _id: assignmentObjId,
      status: "active",
      examId,
      maxAttempts: 2,
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "findOne")
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(concurrentAttempt as never);
    vi.spyOn(AttemptModel, "create").mockRejectedValueOnce({ code: 11000 });

    const result = await startAttempt(studentId, examId, assignmentObjId.toString());

    expect(result.attemptId).toBe(concurrentAttempt._id.toString());
    expect(concurrentAttempt.assignmentId).toEqual(assignmentObjId);
    expect(concurrentSave).toHaveBeenCalledTimes(1);
  });

  it("handles undefined current.scores safely in finalizeAttempt idempotent already-submitted branch (T4-4B)", async () => {
    const attemptObjId = new mongoose.Types.ObjectId();
    const submittedAt = new Date("2026-11-25T10:00:00.000Z");
    const inProgressAttempt = {
      _id: attemptObjId,
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      status: "in_progress" as const,
      answers: [],
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(examId),
        title: "Mock",
        durationMinutes: 60,
        sections: [],
        toObject: () => ({ _id: examId, title: "Mock", sections: [] }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptObjId,
      status: "submitted",
      submittedAt,
      scores: undefined,
    } as never);

    const res = await finalizeAttempt(inProgressAttempt as never, new Date());
    expect(res).toEqual({
      attemptId: attemptObjId.toString(),
      status: "submitted",
      submittedAt,
      scores: {
        listeningRaw: undefined,
        listeningBand: undefined,
        readingRaw: undefined,
        readingBand: undefined,
        writingTask1Band: undefined,
        writingTask2Band: undefined,
        writingBand: undefined,
        overallBand: undefined,
      },
    });
  });

  it("uses hasProAccess in startAttempt and strips speakingSupport/sampleAnswer for FREE practice", async () => {
    const origFlag = env.ENABLE_PREMIUM_TIERS;
    env.ENABLE_PREMIUM_TIERS = true;
    try {
      const sId = new mongoose.Types.ObjectId().toString();
      const exId = new mongoose.Types.ObjectId().toString();
      const qId = new mongoose.Types.ObjectId();

      const buildExamDoc = (isPremium: boolean) => ({
        _id: exId,
        title: "Speaking Practice",
        status: "published",
        kind: "practice",
        isPremium,
        durationMinutes: 15,
        sections: [
          {
            _id: new mongoose.Types.ObjectId(),
            skill: "speaking",
            part: 2,
            title: "Part 2",
            questionGroups: [
              {
                _id: new mongoose.Types.ObjectId(),
                groupType: "speaking_part2",
                instructions: "Speak",
                config: {
                  cueCard: "Describe a trip",
                  sampleVisibility: "always",
                  sampleAnswer: "Pro only sample",
                },
                questions: [
                  {
                    _id: qId,
                    questionNumber: 1,
                    prompt: "Tell me about a trip",
                    speakingSupport: {
                      sampleAnswer: "Pro speaking sample",
                      suggestedVocabulary: ["itinerary"],
                    },
                  },
                ],
              },
            ],
          },
        ],
        toObject: () => buildExamDoc(isPremium),
      });

      // 1) Expired premium user -> PREMIUM_REQUIRED on isPremium=true
      vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(buildExamDoc(true) as never);
      await expect(
        startAttempt(sId, exId, undefined, undefined, {
          role: "student",
          accountTier: "premium",
          proExpiresAt: new Date(Date.now() - 60_000),
        } as never)
      ).rejects.toThrow(ForbiddenError);

      // 2) Free user with active proTrialEndsAt -> allowed on isPremium=true with premium practiceMode
      vi.spyOn(ExamModel, "findById")
        .mockResolvedValueOnce(buildExamDoc(true) as never)
        .mockReturnValueOnce({
          populate: vi.fn().mockResolvedValue(buildExamDoc(true)),
        } as never);
      vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(null as never);
      const createSpy = vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(sId),
        examId: new mongoose.Types.ObjectId(exId),
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 900_000),
        status: "in_progress",
        answers: [],
        practiceMode: "premium",
      } as never);

      const trialStart = await startAttempt(sId, exId, undefined, undefined, {
        role: "student",
        accountTier: "free",
        proTrialEndsAt: new Date(Date.now() + 3_600_000),
      } as never);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ practiceMode: "premium" })
      );
      expect(trialStart.exam.sections[0].questionGroups[0].questions[0].speakingSupport).toBeDefined();

      // 3) Free user without trial starting non-premium practice -> speakingSupport & sampleAnswer stripped
      vi.spyOn(ExamModel, "findById")
        .mockResolvedValueOnce(buildExamDoc(false) as never)
        .mockReturnValueOnce({
          populate: vi.fn().mockResolvedValue(buildExamDoc(false)),
        } as never);
      vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(null as never);
      vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(sId),
        examId: new mongoose.Types.ObjectId(exId),
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 900_000),
        status: "in_progress",
        answers: [],
        practiceMode: "free",
      } as never);

      const freeStart = await startAttempt(sId, exId, undefined, "free", {
        role: "student",
        accountTier: "free",
      } as never);
      const freeGroup = freeStart.exam.sections[0].questionGroups[0];
      expect(freeGroup.config.sampleAnswer).toBeUndefined();
      expect(freeGroup.questions[0].speakingSupport).toBeUndefined();
    } finally {
      env.ENABLE_PREMIUM_TIERS = origFlag;
    }
  });
});
