import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import {
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import * as minioConfig from "../../config/minio.js";
import { MediaModel } from "../media/media.model.js";
import { ClassModel } from "../classes/class.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { WritingRevisionModel } from "../writing-revisions/writing-revision.model.js";
import { TeacherGradingRequestModel } from "../billing/teacher-grading-request.model.js";
import { UserModel } from "../users/user.model.js";
import { AttemptModel } from "./attempt.model.js";
import {
  getAttemptResult,
  getAttemptReview,
  getMyAttempts,
  listSubmissions,
} from "./attempt-reporting.service.js";

function mockExamSelectLean(exam: unknown) {
  return {
    select: vi.fn().mockReturnValue({
      lean: vi.fn().mockResolvedValue(exam),
    }),
  } as never;
}

beforeEach(() => {
  vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getAttemptResult permissions", () => {
  const attemptId = new mongoose.Types.ObjectId();
  const studentOwnerId = new mongoose.Types.ObjectId();
  const strangerStudentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();

  it("throws NotFoundError when attempt does not exist", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(null),
    } as never);

    await expect(
      getAttemptResult(attemptId.toString(), { id: studentOwnerId.toString(), role: "student" })
    ).rejects.toThrow(NotFoundError);
  });

  it("throws ForbiddenError (ATTEMPT_NOT_OWNED) when student does not own attempt", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);

    await expect(
      getAttemptResult(attemptId.toString(), { id: strangerStudentId.toString(), role: "student" })
    ).rejects.toThrow(ForbiddenError);
  });

  it("allows student to access their own attempt when studentId is populated as an object", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: { _id: studentOwnerId, fullName: "Nguyen Giang", email: "giang@example.com" },
      status: "in_progress",
      examId: { _id: new mongoose.Types.ObjectId(), title: "Test Exam" },
      assignmentId: null,
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);

    await expect(
      getAttemptResult(attemptId.toString(), { id: studentOwnerId.toString(), role: "student" })
    ).rejects.toThrow("Bài thi chưa được nộp.");
  });

  it("allows the exam owner teacher to access a student attempt", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "in_progress",
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: teacherId },
      assignmentId: null,
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);

    await expect(
      getAttemptResult(attemptId.toString(), { id: teacherId.toString(), role: "teacher" })
    ).rejects.toThrow("Bài thi chưa được nộp.");
  });

  it("denies a teacher who owns neither the exam nor the assignment nor the student's class", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId() },
      assignmentId: null,
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      getAttemptResult(attemptId.toString(), { id: teacherId.toString(), role: "teacher" })
    ).rejects.toThrow(ForbiddenError);
  });

  it("allows admin to access student attempt without ATTEMPT_NOT_OWNED error", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "in_progress",
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: new mongoose.Types.ObjectId() },
      assignmentId: null,
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);

    await expect(
      getAttemptResult(attemptId.toString(), { id: adminId.toString(), role: "admin" })
    ).rejects.toThrow("Bài thi chưa được nộp.");
  });

  it("allows teacher of student's class to view getAttemptResult on unowned exam (BE-HIGH-02)", async () => {
    const studentId = new mongoose.Types.ObjectId().toString();
    const examId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId.toString(),
        studentId: new mongoose.Types.ObjectId(studentId),
        status: "submitted",
        examId: { _id: new mongoose.Types.ObjectId(examId), createdBy: new mongoose.Types.ObjectId() },
        assignmentId: null,
        answers: [],
        scores: { listeningRaw: 10 },
        questionCount: 10,
        totalPoints: 10,
        resultDetails: [],
      }),
    } as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Unowned Exam",
        kind: "practice",
        status: "published",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);

    const res = await getAttemptResult(attemptId.toString(), {
      id: teacherId.toString(),
      role: "teacher",
    });
    expect(res.attemptId).toBe(attemptId.toString());
  });
});

describe("BUG-05 expired attempt result & score masking", () => {
  const attemptId = new mongoose.Types.ObjectId();
  const studentOwnerId = new mongoose.Types.ObjectId();

  it("returns the result of an expired (auto-submitted) attempt", async () => {
    const examId = new mongoose.Types.ObjectId();
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "expired",
      examId: { _id: examId, createdBy: new mongoose.Types.ObjectId() },
      assignmentId: null,
      answers: [],
      scores: { overallBand: 6 },
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({ _id: examId, title: "T", sections: [] })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);

    const result = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });

    expect(result.status).toBe("expired");
    expect(result.showScore).toBe(true);
    expect(result.scores.overallBand).toBe(6);
  });

  it("masks scores for students when showScoreAfterSubmit is false", async () => {
    const examId = new mongoose.Types.ObjectId();
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
      examId: { _id: examId, createdBy: new mongoose.Types.ObjectId() },
      assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
      answers: [],
      scores: { overallBand: 7 },
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockImplementation(
      () => mockExamSelectLean({ _id: examId, title: "T", sections: [] })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);

    const studentResult = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });
    expect(studentResult.showScore).toBe(false);
    expect(studentResult.scores.overallBand).toBeUndefined();

    const adminResult = await getAttemptResult(attemptId.toString(), {
      id: new mongoose.Types.ObjectId().toString(),
      role: "admin",
    });
    expect(adminResult.showScore).toBe(true);
    expect(adminResult.scores.overallBand).toBe(7);
  });

  it("hides rawScore, percentage, and resources when showScoreAfterSubmit is false", async () => {
    const qId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const attemptIdStr = new mongoose.Types.ObjectId().toString();

    const mockAttempt = {
      _id: attemptIdStr,
      studentId: studentOwnerId.toString(),
      examId: { _id: examId, title: "Mock Exam", durationMinutes: 60 },
      assignmentId: { teacherId: "teacher-1", showScoreAfterSubmit: false },
      status: "submitted",
      answers: [{ questionId: qId, value: "my-answer" }],
      scores: { listeningRaw: 10, listeningBand: 5.0 },
      questionCount: 40,
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        kind: "practice",
        scoringMode: "raw",
        postSubmissionResources: {
          solutionNotes: "Hidden note",
        },
        sections: [
          {
            skill: "listening",
            questionGroups: [
              {
                groupType: "short_answer",
                questions: [
                  {
                    _id: qId,
                    questionNumber: 1,
                    acceptedAnswers: ["correct-answer"],
                    points: 1,
                    explanation: "Hidden explanation",
                  },
                ],
              },
            ],
          },
        ],
      })
    );

    const result = await getAttemptResult(attemptIdStr, {
      id: studentOwnerId.toString(),
      role: "student",
    });
    expect(result.showScore).toBe(false);
    expect(result.postSubmissionResources).toBeNull();
    expect(result.rawScore).toBeUndefined();
    expect(result.percentage).toBeUndefined();
    expect(result.scores).toEqual({});
    expect(result.details[0].acceptedAnswers).toEqual([]);
    expect(result.details[0].isCorrect).toBe(false);
    expect(result.details[0].explanation).toBeNull();
  });
});

describe("getAttemptResult retake status", () => {
  const attemptId = new mongoose.Types.ObjectId();
  const studentOwnerId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const assignmentId = new mongoose.Types.ObjectId();

  it("calculates attemptsUsed and sets canRetake=true when under maxAttempts and active", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
      examId: { _id: examId, status: "published", kind: "mock" },
      assignmentId: {
        _id: assignmentId,
        status: "active",
        maxAttempts: 3,
        deadline: new Date(Date.now() + 86400000),
      },
      answers: [],
      scores: { overallBand: 6.5 },
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Exam 1",
        status: "published",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const result = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });

    expect(result.canRetake).toBe(true);
    expect(result.attemptsUsed).toBe(1);
    expect(result.maxAttempts).toBe(3);
    expect(result.assignmentId).toBe(assignmentId.toString());
  });

  it("sets canRetake=false when attemptsUsed reaches maxAttempts", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
      examId: { _id: examId, status: "published", kind: "mock" },
      assignmentId: {
        _id: assignmentId,
        status: "active",
        maxAttempts: 2,
        deadline: new Date(Date.now() + 86400000),
      },
      answers: [],
      scores: { overallBand: 6.5 },
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Exam 1",
        status: "published",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(2 as never);

    const result = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });

    expect(result.canRetake).toBe(false);
    expect(result.attemptsUsed).toBe(2);
  });

  it("sets canRetake=false when assignment deadline has passed", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
      examId: { _id: examId, status: "published", kind: "mock" },
      assignmentId: {
        _id: assignmentId,
        status: "active",
        maxAttempts: 5,
        deadline: new Date(Date.now() - 3600000),
      },
      answers: [],
      scores: { overallBand: 6.5 },
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Exam 1",
        status: "published",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const result = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });

    expect(result.canRetake).toBe(false);
  });

  it("allows retake for practice mode when published and not closed", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
      examId: { _id: examId, status: "published", kind: "practice" },
      assignmentId: null,
      answers: [],
      scores: { overallBand: 7.0 },
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Practice Exam",
        status: "published",
        kind: "practice",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(3 as never);

    const result = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });

    expect(result.canRetake).toBe(true);
    expect(result.attemptsUsed).toBe(3);
  });

  it("sets canRetake=false when practice exam is closed or unpublished and propagates countDocuments errors", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: studentOwnerId,
      status: "submitted",
      examId: { _id: examId, status: "closed", kind: "practice" },
      assignmentId: null,
      answers: [],
      scores: { listeningRaw: 5 },
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Closed Practice",
        status: "closed",
        kind: "practice",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const closedResult = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });
    expect(closedResult.canRetake).toBe(false);

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Published Past CloseAt",
        status: "published",
        closeAt: new Date(Date.now() - 60_000),
        kind: "practice",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockRejectedValueOnce(new Error("Count failed"));

    await expect(
      getAttemptResult(attemptId.toString(), {
        id: studentOwnerId.toString(),
        role: "student",
      })
    ).rejects.toThrow("Count failed");
  });
});

describe("getAttemptResult snapshot preference & writing-only 0/0", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId();

  it("prefers the snapshot over the live exam", async () => {
    const questionId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId().toString();

    const mockAttempt = {
      _id: attemptId,
      studentId,
      examId: { _id: examId, title: "Mock Exam", durationMinutes: 60 },
      status: "submitted",
      answers: [{ questionId, value: "london" }],
      scores: { listeningRaw: 1 },
      questionCount: 1,
      totalPoints: 2,
      resultDetails: [
        {
          questionId,
          questionNumber: 1,
          groupType: "short_answer",
          skill: "listening",
          studentAnswer: "london",
          acceptedAnswers: ["london"],
          isCorrect: true,
          explanation: "frozen explanation",
          prompt: "City?",
        },
      ],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        kind: "practice",
        scoringMode: "raw",
      })
    );

    const result = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
    });

    expect(result.details).toHaveLength(1);
    expect(result.details[0]).toMatchObject({
      studentAnswer: "london",
      acceptedAnswers: ["london"],
      isCorrect: true,
      explanation: "frozen explanation",
    });
  });

  it("preserves 0/0 for writing-only getAttemptResult (BE-HIGH-10)", async () => {
    const writingQ = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: new mongoose.Types.ObjectId(studentId),
        status: "submitted",
        examId,
        assignmentId: null,
        answers: [],
        scores: {},
        questionCount: 0,
        totalPoints: 0,
        resultDetails: [
          {
            questionId: writingQ,
            groupType: "writing_task_1",
            skill: "writing",
            studentAnswer: "Essay",
            acceptedAnswers: [],
            isCorrect: false,
            explanation: null,
            points: 1,
          },
        ],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Writing Only",
        kind: "practice",
        status: "published",
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const writingResult = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
    });
    expect(writingResult.questionCount).toBe(0);
    expect(writingResult.totalPoints).toBe(0);
  });
});

describe("YouPass Free vs Premium resource locking & getAttemptReview", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();
  const prevPremiumFlag = env.ENABLE_PREMIUM_TIERS;

  beforeEach(() => {
    env.ENABLE_PREMIUM_TIERS = true;
  });

  afterEach(() => {
    env.ENABLE_PREMIUM_TIERS = prevPremiumFlag;
  });

  it("strips postSubmissionResources and review transcript in Free mode but reveals them in Premium mode", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const resources = {
      solutionVideoUrl: "https://youtu.be/secret",
      solutionNotes: "Ghi chú chi tiết",
    };

    // 1. Free mode attempt result
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(attemptId),
        studentId: new mongoose.Types.ObjectId(studentId),
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: null,
        status: "submitted",
        practiceMode: "free",
        answers: [],
        scores: { listeningRaw: 5 },
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: new mongoose.Types.ObjectId(examId),
        title: "Listening T1",
        kind: "practice",
        status: "published",
        postSubmissionResources: resources,
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const freeResult = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
      accountTier: "free",
    });
    expect(freeResult.resourcesLocked).toBe(true);
    expect(freeResult.practiceMode).toBe("free");
    expect(freeResult.postSubmissionResources).toBeNull();

    // 2. Review in Free mode strips transcript (uses loadPopulatedExam)
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(attemptId),
        studentId: new mongoose.Types.ObjectId(studentId),
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: null,
        status: "submitted",
        practiceMode: "free",
        answers: [],
        questionOrder: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(examId),
        title: "Listening T1",
        kind: "practice",
        durationMinutes: 20,
        sections: [
          {
            _id: new mongoose.Types.ObjectId(),
            skill: "listening",
            part: 1,
            transcript: "Audio transcript secret",
            questionGroups: [],
          },
        ],
        toObject: () => ({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Listening T1",
          kind: "practice",
          durationMinutes: 20,
          sections: [
            {
              _id: new mongoose.Types.ObjectId(),
              skill: "listening",
              part: 1,
              transcript: "Audio transcript secret",
              questionGroups: [],
            },
          ],
        }),
      }),
    } as never);

    const freeReview = await getAttemptReview(attemptId, {
      id: studentId,
      role: "student",
      accountTier: "free",
    });
    expect(freeReview.resourcesLocked).toBe(true);
    expect(freeReview.exam.sections[0].transcript).toBeNull();

    // 3. Premium mode reveals postSubmissionResources
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(attemptId),
        studentId: new mongoose.Types.ObjectId(studentId),
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: null,
        status: "submitted",
        practiceMode: "premium",
        answers: [],
        scores: { listeningRaw: 5 },
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: new mongoose.Types.ObjectId(examId),
        title: "Listening T1",
        kind: "practice",
        status: "published",
        postSubmissionResources: resources,
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const premiumResult = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
      accountTier: "premium",
    });
    expect(premiumResult.resourcesLocked).toBe(false);
    expect(premiumResult.postSubmissionResources).toEqual(resources);
  });

  it("bypasses resource locking when ENABLE_PREMIUM_TIERS is false", async () => {
    env.ENABLE_PREMIUM_TIERS = false;

    const attemptId = new mongoose.Types.ObjectId().toString();
    const resources = {
      solutionVideoUrl: "https://youtu.be/unlocked",
      solutionNotes: "Ghi chú chi tiết",
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(attemptId),
        studentId: new mongoose.Types.ObjectId(studentId),
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: null,
        status: "submitted",
        practiceMode: "free",
        answers: [],
        scores: { listeningRaw: 5 },
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: new mongoose.Types.ObjectId(examId),
        title: "Listening T1",
        kind: "practice",
        status: "published",
        postSubmissionResources: resources,
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const freeResultWhenDisabled = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
      accountTier: "free",
    });
    expect(freeResultWhenDisabled.resourcesLocked).toBe(false);
    expect(freeResultWhenDisabled.postSubmissionResources).toEqual(resources);
  });

  it("getAttemptReview hides post-submit content when showScoreAfterSubmit is false and rejects unsubmitted attempts", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: new mongoose.Types.ObjectId(studentId),
        examId: new mongoose.Types.ObjectId(examId),
        status: "in_progress",
        assignmentId: null,
      }),
    } as never);
    await expect(
      getAttemptReview(attemptId, { id: studentId, role: "student" })
    ).rejects.toMatchObject({ errorCode: "EXAM_NOT_SUBMITTED" });

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: new mongoose.Types.ObjectId(studentId),
        examId: new mongoose.Types.ObjectId(examId),
        status: "submitted",
        assignmentId: { showScoreAfterSubmit: false },
        answers: [],
        questionOrder: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(examId),
        title: "Mock",
        kind: "mock",
        durationMinutes: 60,
        sections: [
          {
            _id: new mongoose.Types.ObjectId(),
            skill: "listening",
            part: 1,
            transcript: "Hidden transcript",
            questionGroups: [],
          },
        ],
      }),
    } as never);

    const review = await getAttemptReview(attemptId, {
      id: studentId,
      role: "student",
    });
    expect(review.showScore).toBe(false);
    expect(review.exam.sections[0].transcript).toBeNull();
  });
});

describe("getMyAttempts & listSubmissions", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("supports multi-status in getMyAttempts and rejects invalid ObjectIds in getMyAttempts & listSubmissions", async () => {
    let capturedFilter: Record<string, unknown> | undefined;
    vi.spyOn(AttemptModel, "countDocuments").mockImplementationOnce((f: unknown) => {
      capturedFilter = f as Record<string, unknown>;
      return Promise.resolve(0) as never;
    });
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    } as never);

    await getMyAttempts(studentId, {
      page: 1,
      limit: 10,
      status: "submitted,expired",
    });
    expect(capturedFilter?.status).toEqual({ $in: ["submitted", "expired"] });

    await expect(
      getMyAttempts(studentId, { page: 1, limit: 10, examId: "bad-id" })
    ).rejects.toMatchObject({ errorCode: "VALIDATION_ERROR" });

    await expect(
      listSubmissions({ id: "admin-1", role: "admin" }, { page: 1, limit: 20, classId: "bad-id" })
    ).rejects.toMatchObject({ errorCode: "VALIDATION_ERROR" });

    await expect(
      listSubmissions({ id: "admin-1", role: "admin" }, { page: 1, limit: 20, studentId: "bad-id" })
    ).rejects.toMatchObject({ errorCode: "VALIDATION_ERROR" });

    await expect(
      listSubmissions({ id: "admin-1", role: "admin" }, { page: 1, limit: 20, examId: "bad-id" })
    ).rejects.toMatchObject({ errorCode: "VALIDATION_ERROR" });
  });

  it("masks band scores and computes rawScore/percentage in getMyAttempts for practice/raw mode", async () => {
    const mockExamId = new mongoose.Types.ObjectId();
    const practiceExamId = new mongoose.Types.ObjectId();
    const now = new Date();

    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(2 as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([
        {
          _id: new mongoose.Types.ObjectId(),
          examId: {
            _id: practiceExamId,
            title: "Practice 1",
            durationMinutes: 20,
            kind: "practice",
            sections: [{ skill: "reading" }],
          },
          examKind: "practice",
          startedAt: now,
          expiresAt: now,
          submittedAt: now,
          status: "submitted",
          scores: { readingRaw: 8, readingBand: 6.5, overallBand: 6.5 },
          totalPoints: 10,
          suspicious: false,
        },
        {
          _id: new mongoose.Types.ObjectId(),
          examId: {
            _id: mockExamId,
            title: "Mock 1",
            durationMinutes: 60,
            kind: "mock",
            sections: [{ skill: "listening" }, { skill: "reading" }],
          },
          examKind: "mock",
          scoringMode: "band",
          startedAt: now,
          expiresAt: now,
          submittedAt: now,
          status: "submitted",
          scores: { listeningRaw: 30, listeningBand: 7, overallBand: 7 },
          totalPoints: 40,
          suspicious: false,
        },
      ]),
    } as never);

    const result = await getMyAttempts(studentId, { page: 1, limit: 10 });
    expect(result.items[0].scoringMode).toBe("raw");
    expect(result.items[0].rawScore).toBe(8);
    expect(result.items[0].percentage).toBe(80);
    expect(result.items[0].scores.readingBand).toBeUndefined();
    expect(result.items[0].scores.overallBand).toBeUndefined();

    expect(result.items[1].scoringMode).toBe("band");
    expect(result.items[1].percentage).toBeUndefined();
    expect(result.items[1].scores.overallBand).toBe(7);
  });

  it("listSubmissions filters by classId, examKind, skill, suspicious, search and computes writingGraded", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const classId = new mongoose.Types.ObjectId();
    const a1 = new mongoose.Types.ObjectId();
    const a2 = new mongoose.Types.ObjectId();
    const u1 = new mongoose.Types.ObjectId();
    const e1 = new mongoose.Types.ObjectId();

    // Non-owner teacher blocked from classId filter (after getTeacherAttemptScope resolves)
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: e1 }]),
      }),
    } as never);
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: classId,
          teacherId: new mongoose.Types.ObjectId(),
          students: [u1],
        }),
      }),
    } as never);
    await expect(
      listSubmissions(
        { id: teacherId, role: "teacher" },
        { page: 1, limit: 20, classId: classId.toString() }
      )
    ).rejects.toThrow(ForbiddenError);

    // Search with no matches short-circuits cleanly
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    const emptySearch = await listSubmissions(
      { id: "admin-1", role: "admin" },
      { page: 1, limit: 20, search: "nonexistent" }
    );
    expect(emptySearch).toEqual({
      items: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 1,
    });

    // Admin query with filters + writingGraded flag
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: classId,
          teacherId: new mongoose.Types.ObjectId(teacherId),
          students: [u1],
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(2 as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
          _id: a1,
          studentId: { _id: u1, fullName: "Alice", email: "alice@example.com" },
          examId: { _id: e1, title: "Writing 1", kind: "practice", sections: [{ skill: "writing", part: 1 }] },
          examKind: "practice",
          skills: ["writing"],
          startedAt: new Date("2026-11-25T09:00:00Z"),
          submittedAt: new Date("2026-11-25T09:30:00Z"),
          scores: { writingBand: 7 },
          suspicious: true,
          totalPoints: 0,
        },
        {
          _id: a2,
          studentId: { _id: u1, fullName: "Alice", email: "alice@example.com" },
          examId: { _id: e1, title: "Writing 2", kind: "practice", sections: [{ skill: "writing", part: 2 }] },
          examKind: "practice",
          skills: ["writing"],
          startedAt: new Date("2026-11-25T10:00:00Z"),
          submittedAt: new Date("2026-11-25T10:30:00Z"),
          scores: {},
          suspicious: false,
          totalPoints: 0,
        },
      ]),
    } as never);
    vi.spyOn(WritingReviewModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ attemptId: a1 }]),
      }),
    } as never);

    const res = await listSubmissions(
      { id: "admin-1", role: "admin" },
      {
        page: 1,
        limit: 20,
        classId: classId.toString(),
        examKind: "practice",
        skill: "writing",
        suspicious: "true",
      }
    );

    expect(res.total).toBe(2);
    expect(res.items[0].writingGraded).toBe(true);
    expect(res.items[1].writingGraded).toBe(false);
    expect(res.items[0].durationSeconds).toBe(1800);
  });

  it("filters getMyAttempts by examKind, skill, search, and combined examId + search", async () => {
    const matchedExamId = new mongoose.Types.ObjectId();
    const otherExamId = new mongoose.Types.ObjectId();
    const capturedFilters: Array<Record<string, unknown>> = [];

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: matchedExamId }]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockImplementationOnce((f: unknown) => {
      capturedFilters.push(f as Record<string, unknown>);
      return Promise.resolve(0) as never;
    });
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      populate: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    } as never);

    await getMyAttempts(studentId, {
      page: 1,
      limit: 10,
      examKind: "mock",
      skill: "writing",
      search: "Cam 18",
    });

    expect(capturedFilters[0].$or).toEqual([
      { examKind: "mock" },
      { examKind: { $exists: false } },
    ]);
    expect(capturedFilters[0].skills).toBe("writing");
    expect(capturedFilters[0].examId).toEqual({ $in: [matchedExamId] });

    // Empty search result short-circuits cleanly without querying AttemptModel
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    const countSpy = vi.spyOn(AttemptModel, "countDocuments");
    countSpy.mockClear();
    const emptySearchRes = await getMyAttempts(studentId, {
      page: 2,
      limit: 10,
      search: "missing-title",
    });
    expect(emptySearchRes).toEqual({
      items: [],
      pagination: { total: 0, page: 2, limit: 10, totalPages: 1 },
    });
    expect(countSpy).not.toHaveBeenCalled();

    // Disjoint examId + search short-circuits cleanly
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: matchedExamId }]),
      }),
    } as never);
    const disjointRes = await getMyAttempts(studentId, {
      page: 1,
      limit: 10,
      examId: otherExamId.toString(),
      search: "Cam 18",
    });
    expect(disjointRes.items).toEqual([]);
    expect(disjointRes.pagination.total).toBe(0);
  });

  it("uses $lookup + $facet in listSubmissions when gradingStatus is pending_writing or graded", async () => {
    const attempt1 = new mongoose.Types.ObjectId();
    const student1 = new mongoose.Types.ObjectId();
    const exam1 = new mongoose.Types.ObjectId();

    const capturedPipelines: Array<Array<Record<string, unknown>>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementation((pipeline: unknown) => {
      capturedPipelines.push(pipeline as Array<Record<string, unknown>>);
      return Promise.resolve([
        {
          metadata: [{ total: 3 }],
          items: [
            {
              _id: attempt1,
              studentId: { _id: student1, fullName: "Bob", email: "bob@test.com" },
              examId: { _id: exam1, title: "Mock Writing", kind: "mock", sections: [{ skill: "writing", part: 1 }] },
              examKind: "mock",
              skills: ["writing"],
              startedAt: new Date("2026-11-26T08:00:00Z"),
              submittedAt: new Date("2026-11-26T09:00:00Z"),
              scores: {},
              suspicious: false,
              totalPoints: 0,
              writingGraded: false,
            },
          ],
        },
      ]) as never;
    });

    const pendingRes = await listSubmissions(
      { id: "admin-1", role: "admin" },
      { page: 2, limit: 1, gradingStatus: "pending_writing" }
    );

    expect(pendingRes.total).toBe(3);
    expect(pendingRes.totalPages).toBe(3);
    expect(pendingRes.items[0]).toMatchObject({
      attemptId: attempt1.toString(),
      studentName: "Bob",
      examTitle: "Mock Writing",
      writingGraded: false,
      durationSeconds: 3600,
    });
    const pendingMatch = capturedPipelines[0][0].$match as {
      $and?: Array<Record<string, unknown>>;
    };
    expect(pendingMatch.$and).toEqual(
      expect.arrayContaining([{ skills: "writing" }])
    );
    expect(capturedPipelines[0][2]).toEqual({ $match: { _reviews: { $size: 0 } } });

    await listSubmissions(
      { id: "admin-1", role: "admin" },
      { page: 1, limit: 20, gradingStatus: "graded" }
    );
    expect(capturedPipelines[1][2]).toEqual({
      $match: {
        $or: [
          { "_reviews.0": { $exists: true } },
          { skills: { $ne: "writing" } },
        ],
      },
    });
  });
});

describe("Phase 2 explanationDoc masking & post-submit presigning (getAttemptResult & getAttemptReview)", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId();
  const qId = new mongoose.Types.ObjectId();
  const expImgId = new mongoose.Types.ObjectId();
  const notesImgId = new mongoose.Types.ObjectId();
  const solDocId = new mongoose.Types.ObjectId();
  const vocabAudioId = new mongoose.Types.ObjectId();
  const vocabImgId = new mongoose.Types.ObjectId();

  const expDoc = {
    type: "doc",
    content: [{ type: "image", attrs: { mediaId: expImgId.toString() } }],
  };
  const notesDoc = {
    type: "doc",
    content: [{ type: "image", attrs: { mediaId: notesImgId.toString() } }],
  };

  it("masks explanationDoc to null and omits richMedia / postSubmissionResources when showScore is false (Invariant I2)", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const mockAttempt = {
      _id: attemptId,
      studentId,
      examId: { _id: examId, title: "Hidden Exam", durationMinutes: 60 },
      assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
      status: "submitted",
      answers: [{ questionId: qId, value: "answer" }],
      scores: { listeningRaw: 1 },
      resultDetails: [
        {
          questionId: qId,
          questionNumber: 1,
          groupType: "short_answer",
          skill: "listening",
          studentAnswer: "answer",
          acceptedAnswers: ["answer"],
          isCorrect: true,
          explanation: "Secret text",
          explanationDoc: expDoc,
          prompt: "Q1",
        },
      ],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        kind: "practice",
        postSubmissionResources: {
          solutionNotesDoc: notesDoc,
          solutionDocumentMediaId: solDocId,
          vocabularyItems: [
            { word: "test", meaning: "thử", audioMediaId: vocabAudioId, imageMediaId: vocabImgId },
          ],
        },
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    const mediaSpy = vi.spyOn(MediaModel, "find");

    const result = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
    });

    expect(result.showScore).toBe(false);
    expect(result.details[0]?.explanation).toBeNull();
    expect(result.details[0]?.explanationDoc).toBeNull();
    expect(result.postSubmissionResources).toBeNull();
    expect(result.richMedia).toBeUndefined();
    expect(mediaSpy).not.toHaveBeenCalled();
  });

  it("returns snapshot explanationDoc and presigns richMedia, solutionDocumentUrl, and vocab URLs when showScore is true", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const mockAttempt = {
      _id: attemptId,
      studentId,
      examId: { _id: examId, title: "Visible Exam", durationMinutes: 60 },
      assignmentId: null,
      status: "submitted",
      practiceMode: "premium",
      answers: [{ questionId: qId, value: "answer" }],
      scores: { listeningRaw: 1 },
      resultDetails: [
        {
          questionId: qId,
          questionNumber: 1,
          groupType: "short_answer",
          skill: "listening",
          studentAnswer: "answer",
          acceptedAnswers: ["answer"],
          isCorrect: true,
          explanation: "Snapshot text",
          explanationDoc: expDoc,
          prompt: "Q1",
        },
      ],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        kind: "practice",
        status: "published",
        postSubmissionResources: {
          solutionNotesDoc: notesDoc,
          solutionDocumentMediaId: solDocId,
          vocabularyItems: [
            { word: "test", meaning: "thử", audioMediaId: vocabAudioId, imageMediaId: vocabImgId },
          ],
        },
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: expImgId, key: "uploads/image/exp.png", type: "image", originalName: "exp.png" },
        { _id: notesImgId, key: "uploads/image/notes.png", type: "image", originalName: "notes.png" },
        { _id: solDocId, key: "uploads/document/sol.pdf", type: "document", originalName: "sol.pdf" },
        { _id: vocabAudioId, key: "uploads/audio/v.mp3", type: "audio", originalName: "v.mp3" },
        { _id: vocabImgId, key: "uploads/image/v.png", type: "image", originalName: "v.png" },
      ]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/signed/${key}`)
    );

    const result = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
      accountTier: "premium",
    });

    expect(result.showScore).toBe(true);
    expect(result.details[0]?.explanationDoc).toEqual(expDoc);
    expect(result.richMedia).toEqual({
      [expImgId.toString()]: "https://cdn.example.com/signed/uploads/image/exp.png",
      [notesImgId.toString()]: "https://cdn.example.com/signed/uploads/image/notes.png",
    });
    expect(result.postSubmissionResources?.solutionDocumentUrl).toBe(
      "https://cdn.example.com/signed/uploads/document/sol.pdf"
    );
    expect(result.postSubmissionResources?.vocabularyItems?.[0]?.audioUrl).toBe(
      "https://cdn.example.com/signed/uploads/audio/v.mp3"
    );
    expect(result.postSubmissionResources?.vocabularyItems?.[0]?.imageUrl).toBe(
      "https://cdn.example.com/signed/uploads/image/v.png"
    );
  });

  it("gates post-submit richMedia in getAttemptReview on showScore && !resourcesLocked", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const passageImgId = new mongoose.Types.ObjectId();

    const makeExamDoc = () => ({
      _id: examId,
      title: "Review Exam",
      kind: "practice",
      durationMinutes: 30,
      postSubmissionResources: {
        solutionNotesDoc: notesDoc,
      },
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          title: "P1",
          passageDoc: { type: "doc", content: [{ type: "image", attrs: { mediaId: passageImgId.toString() } }] },
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "short_answer",
              instructions: "",
              config: {},
              questions: [
                {
                  _id: qId,
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["a"],
                  points: 1,
                  explanationDoc: expDoc,
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
      toObject() {
        return this;
      },
    });

    // 1. Hidden score -> only passageImgId presigned, NOT expImgId / notesImgId
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: new mongoose.Types.ObjectId(studentId),
        examId,
        assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        status: "submitted",
        answers: [],
        questionOrder: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeExamDoc()),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: passageImgId, key: "uploads/image/p.png", type: "image", originalName: "p.png" },
      ]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockImplementation((key: string) =>
      Promise.resolve(`https://cdn.example.com/signed/${key}`)
    );

    const hiddenReview = await getAttemptReview(attemptId, {
      id: studentId,
      role: "student",
    });
    expect(hiddenReview.showScore).toBe(false);
    expect(hiddenReview.exam.richMedia).toEqual({
      [passageImgId.toString()]: "https://cdn.example.com/signed/uploads/image/p.png",
    });
    expect(hiddenReview.richMedia).toBeUndefined();

    // 2. Visible score & unlocked -> post-submit richMedia included
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: new mongoose.Types.ObjectId(studentId),
        examId,
        assignmentId: null,
        practiceMode: "premium",
        status: "submitted",
        answers: [],
        questionOrder: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeExamDoc()),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: passageImgId, key: "uploads/image/p.png", type: "image", originalName: "p.png" },
        { _id: expImgId, key: "uploads/image/e.png", type: "image", originalName: "e.png" },
        { _id: notesImgId, key: "uploads/image/n.png", type: "image", originalName: "n.png" },
      ]),
    } as never);

    const visibleReview = await getAttemptReview(attemptId, {
      id: studentId,
      role: "student",
      accountTier: "premium",
    });
    expect(visibleReview.showScore).toBe(true);
    expect(visibleReview.richMedia).toEqual({
      [expImgId.toString()]: "https://cdn.example.com/signed/uploads/image/e.png",
      [notesImgId.toString()]: "https://cdn.example.com/signed/uploads/image/n.png",
    });
  });
});

describe("getAttemptResult revisionAvailable (BE-6B)", () => {
  it("returns revisionAvailable=true when published revision exists and showScore=true, and omits it when showScore=false", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    vi.spyOn(mongoose.connection, "readyState", "get").mockReturnValue(1);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId,
        assignmentId: null,
        status: "submitted",
        answers: [],
        scores: {},
        resultDetails: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({ _id: examId, title: "Writing", kind: "practice", sections: [] })
    );
    const existsSpy = vi
      .spyOn(WritingRevisionModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);

    const visible = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(existsSpy).toHaveBeenCalledWith({
      attemptId,
      publishedToStudent: true,
    });
    expect(visible.revisionAvailable).toBe(true);

    // Hidden score -> revisionAvailable not exposed and exists not called
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId,
        assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        status: "submitted",
        answers: [],
        scores: {},
        resultDetails: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({ _id: examId, title: "Writing", kind: "practice", sections: [] })
    );

    const hidden = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(hidden.showScore).toBe(false);
    expect(hidden.revisionAvailable).toBeUndefined();
    expect(existsSpy).toHaveBeenCalledTimes(1);
  });
});

describe("Phase 10 Pro access, gradingRequests & support lock", () => {
  const originalTierFlag = env.ENABLE_PREMIUM_TIERS;

  afterEach(() => {
    env.ENABLE_PREMIUM_TIERS = originalTierFlag;
  });

  it("gates postLessonSteps & resourcesLocked via hasProAccess and returns gradingRequests summary", async () => {
    env.ENABLE_PREMIUM_TIERS = true;
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const reqId = new mongoose.Types.ObjectId();

    const practiceExam = {
      _id: examId,
      title: "Practice Listening",
      kind: "practice",
      listeningAudioMediaId: new mongoose.Types.ObjectId(),
      sections: [{ skill: "listening", part: 1, title: "P1", questionGroups: [] }],
      lessonContent: {
        dictation: {
          segments: [
            { _id: new mongoose.Types.ObjectId(), order: 1, startSec: 0, endSec: 5, transcript: "hello" },
          ],
        },
        postVocabulary: {
          enabled: true,
          imageMatching: {
            items: [{ _id: new mongoose.Types.ObjectId(), word: "apple" }],
          },
        },
      },
      postSubmissionResources: { solutionNotes: "Full explanation" },
    };

    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null as never);
    vi.spyOn(WritingRevisionModel, "exists").mockResolvedValue(null as never);
    vi.spyOn(TeacherGradingRequestModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        sort: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            {
              _id: reqId,
              skill: "writing",
              status: "pending_grading",
              createdAt: new Date("2026-01-01T00:00:00Z"),
              completedAt: null,
            },
          ]),
        }),
      }),
    } as never);

    vi.spyOn(AttemptModel, "findById").mockImplementation(() => ({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId,
        assignmentId: null,
        examKind: "practice",
        practiceMode: "free",
        status: "submitted",
        answers: [],
        scores: {},
        resultDetails: [],
      }),
    }) as never);
    vi.spyOn(ExamModel, "findById").mockImplementation(() =>
      mockExamSelectLean(practiceExam)
    );

    const freeRes = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });
    expect(freeRes.resourcesLocked).toBe(true);
    expect(freeRes.postLessonSteps).toEqual(["resources"]);
    expect(freeRes.gradingRequests).toEqual([
      expect.objectContaining({
        id: reqId.toString(),
        skill: "writing",
        status: "pending_grading",
      }),
    ]);

    const trialRes = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
      proTrialEndsAt: new Date(Date.now() + 3_600_000),
    });
    expect(trialRes.resourcesLocked).toBe(false);
    expect(trialRes.postLessonSteps).toEqual(["dictation", "resources", "post_vocabulary"]);

    const expiredRes = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
      accountTier: "premium",
      proExpiresAt: new Date(Date.now() - 3_600_000),
    });
    expect(expiredRes.resourcesLocked).toBe(true);
    expect(expiredRes.postLessonSteps).toEqual(["resources"]);
  });

  it("strips speakingSupport and sampleAnswer on getAttemptReview when resourcesLocked is true", async () => {
    env.ENABLE_PREMIUM_TIERS = true;
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId,
        assignmentId: null,
        examKind: "practice",
        practiceMode: "free",
        status: "submitted",
        answers: [],
        scores: {},
        resultDetails: [],
      }),
    } as never);

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: examId,
        title: "Speaking & Writing Practice",
        kind: "practice",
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
                  cueCard: "Describe a book",
                  sampleVisibility: "always",
                  sampleAnswer: "Secret sample essay",
                },
                questions: [
                  {
                    _id: qId,
                    questionNumber: 1,
                    prompt: "Speak for 2 minutes",
                    speakingSupport: {
                      sampleAnswer: "Secret speaking sample",
                      suggestedVocabulary: ["eloquent"],
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
    } as never);

    vi.spyOn(MediaModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    const review = await getAttemptReview(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });
    expect(review.resourcesLocked).toBe(true);
    const group = review.exam.sections[0].questionGroups[0];
    expect(group.config.sampleAnswer).toBeUndefined();
    expect(group.questions[0].speakingSupport).toBeUndefined();
  });

  it("passes _id: attempt._id to assertTeacherCanViewAttempt so paid-request grader can view getAttemptResult", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const graderId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId: { _id: examId, createdBy: new mongoose.Types.ObjectId() },
        assignmentId: null,
        status: "submitted",
        examKind: "practice",
        answers: [],
        resultDetails: [],
      }),
    } as never);
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [],
      classIds: [],
      canGradeWriting: true,
      canGradeSpeaking: false,
      canGradePaidRequests: true,
    });
    const reqFindSpy = vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: new mongoose.Types.ObjectId(),
          attemptId,
          skill: "writing",
        }),
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce(
      mockExamSelectLean({
        _id: examId,
        title: "Paid Attempt",
        kind: "practice",
        status: "published",
        sections: [],
      })
    );
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);

    const res = await getAttemptResult(attemptId.toString(), {
      id: graderId.toString(),
      role: "teacher",
      teacherMode: "grader",
    });

    expect(res.attemptId).toBe(attemptId.toString());
    expect(reqFindSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId })
    );
  });
});
