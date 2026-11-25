import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import * as minioConfig from "../../config/minio.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { ExamModel, type IExam } from "../exams/exam.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel } from "../users/user.model.js";
import { AttemptModel } from "./attempt.model.js";
import {
  applyQuestionOrder,
  buildCandidateExam,
  buildResultDetails,
  canAccessAttemptResult,
  collectCandidateQuestionIds,
  collectExamMediaIds,
  collectExamQuestionBuckets,
  computeRemainingSeconds,
  examMediaPresignTtl,
  finalizeAttempt,
  getAttemptForRecovery,
  getAttemptResult,
  getAttemptReview,
  getAttemptRevision,
  getMyAttempts,
  gradeGroupedQuestions,
  gradeGroupedQuestionsDetailed,
  listSubmissions,
  loadPopulatedExam,
  presignMediaMap,
  shuffleQuestionIds,
  startAttempt,
  stripGroupConfig,
  submitAttempt,
  type CandidateExam,
  type RawExamObject,
} from "./attempt.service.js";

/** Build a question item as stored inside an exam question group. */
function makeGroupQuestion(overrides: Record<string, unknown> = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    questionNumber: 1,
    prompt: "Write the answer.",
    acceptedAnswers: ["secret-answer"],
    points: 1,
    explanation: "secret-explanation",
    mediaIds: [] as unknown[],
    ...overrides,
  };
}

/** Build a single question group wrapping one (or more) group questions. */
function makeGroup(overrides: Record<string, unknown> = {}) {
  const { questions, ...rest } = overrides;
  return {
    _id: new mongoose.Types.ObjectId(),
    groupType: "form_completion",
    instructions: "",
    config: {},
    questions: (questions as unknown[] | undefined) ?? [makeGroupQuestion()],
    ...rest,
  };
}

beforeEach(() => {
  vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
});

describe("computeRemainingSeconds", () => {
  it("floors the remaining duration in seconds", () => {
    const now = Date.now();
    const expiresAt = new Date(now + 90_500);

    expect(computeRemainingSeconds(expiresAt, now)).toBe(90);
  });

  it("never returns a negative value", () => {
    const now = Date.now();
    const expiresAt = new Date(now - 5_000);

    expect(computeRemainingSeconds(expiresAt, now)).toBe(0);
  });
});

describe("buildCandidateExam", () => {
  const examStub = {
    toObject: () => ({
      _id: new mongoose.Types.ObjectId(),
      title: "IELTS Mock 01",
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "Section 1",
          instructions: "Answer questions 1-10.",
          passageText: undefined,
          mediaIds: [new mongoose.Types.ObjectId()],
          questionGroups: [makeGroup({ questions: [makeGroupQuestion({ points: 2 })] })],
        },
      ],
    }),
  } as unknown as IExam;

  it("defaults disableTextSelection to false", () => {
    const candidate = buildCandidateExam(examStub);
    expect(candidate.disableTextSelection).toBe(false);
  });

  it("exposes disableTextSelection to candidates", () => {
    const examWithBlock = {
      ...examStub,
      disableTextSelection: true,
    } as unknown as IExam;

    const candidate = buildCandidateExam(examWithBlock);
    expect(candidate.disableTextSelection).toBe(true);
  });

  it("strips acceptedAnswers and explanation from every question", () => {
    const candidate = buildCandidateExam(examStub);
    const serialized = JSON.stringify(candidate);

    expect(serialized).not.toContain("acceptedAnswers");
    expect(serialized).not.toContain("explanation");
    expect(serialized).not.toContain("secret-answer");
    expect(serialized).not.toContain("secret-explanation");
  });

  it("keeps the candidate-facing question fields", () => {
    const candidate = buildCandidateExam(examStub);
    const question = candidate.sections[0].questionGroups[0].questions[0];

    expect(candidate.title).toBe("IELTS Mock 01");
    expect(candidate.sections[0].skill).toBe("listening");
    expect(question.prompt).toBe("Write the answer.");
    expect(question.points).toBe(2);
  });

  it("heals legacy duplicate/out-of-order numbers and template blanks", () => {
    const legacyExam = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Legacy numbering",
        sections: [
          {
            skill: "listening",
            part: 1,
            title: "Part 1",
            questionGroups: [
              makeGroup({
                questions: [
                  makeGroupQuestion({ questionNumber: 6 }),
                  makeGroupQuestion({ questionNumber: 7 }),
                ],
              }),
              makeGroup({
                config: { template: "Name: [1]\nCity: [2]" },
                questions: [
                  makeGroupQuestion({ questionNumber: 2 }),
                  makeGroupQuestion({ questionNumber: 3 }),
                ],
              }),
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(legacyExam);
    const groups = candidate.sections[0].questionGroups;

    expect(
      groups.flatMap((group) => group.questions.map((q) => q.questionNumber))
    ).toEqual([1, 2, 3, 4]);
    expect(groups[1].config.template).toBe("Name: [3]\nCity: [4]");
  });

  it("populates media URLs for section and question media", () => {
    const sectionMediaDoc = {
      _id: new mongoose.Types.ObjectId(),
      key: "audio/test.mp3",
      type: "audio" as const,
      originalName: "test.mp3",
    };
    const questionMediaDoc = {
      _id: new mongoose.Types.ObjectId(),
      key: "images/diagram.png",
      type: "image" as const,
      originalName: "diagram.png",
    };

    const examWithMedia = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Media Exam",
        sections: [
          {
            skill: "listening",
            part: 1,
            title: "Section 1",
            instructions: "Listen",
            passageText: null,
            mediaIds: [sectionMediaDoc],
            questionGroups: [
              makeGroup({ questions: [makeGroupQuestion({ mediaIds: [questionMediaDoc] })] }),
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(examWithMedia);
    expect(candidate.sections[0].media).toHaveLength(1);
    expect(candidate.sections[0].media[0].url).toContain("audio/test.mp3");
    expect(candidate.sections[0].media[0].type).toBe("audio");
    expect(candidate.sections[0].questionGroups[0].questions[0].media).toHaveLength(1);
    expect(candidate.sections[0].questionGroups[0].questions[0].media[0].url).toContain(
      "images/diagram.png"
    );
    expect(candidate.sections[0].questionGroups[0].questions[0].media[0].type).toBe("image");
  });

  it("resolves a group-level image (config.imageMediaId) from the media url map", () => {
    const groupImageId = new mongoose.Types.ObjectId().toString();
    const examWithGroupImage = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Group image exam",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            instructions: "Look at the diagram",
            mediaIds: [],
            questionGroups: [
              makeGroup({
                groupType: "diagram_labelling",
                config: { imageMediaId: groupImageId },
              }),
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const urlMap = new Map([[groupImageId, "https://media.local/diagram.png"]]);
    const candidate = buildCandidateExam(examWithGroupImage, urlMap);
    const group = candidate.sections[0].questionGroups[0];

    expect(group.media).toHaveLength(1);
    expect(group.media[0]).toMatchObject({
      id: groupImageId,
      url: "https://media.local/diagram.png",
      type: "image",
    });
    // Raw id stays in config for the editor round-trip.
    expect(group.config.imageMediaId).toBe(groupImageId);
  });

  it("skips group-level images that cannot be resolved", () => {
    const examWithGroupImage = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Group image exam",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            mediaIds: [],
            questionGroups: [makeGroup({ config: { imageMediaId: "not-an-object-id" } })],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(examWithGroupImage);
    expect(candidate.sections[0].questionGroups[0].media).toEqual([]);
  });
});

describe("collectExamMediaIds", () => {
  function examWithGroupConfig(config: Record<string, unknown>): IExam {
    return {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Collect",
        sections: [
          {
            skill: "listening",
            part: 2,
            title: "Part 2",
            mediaIds: [],
            questionGroups: [makeGroup({ config })],
          },
        ],
      }),
    } as unknown as IExam;
  }

  it("includes group-level config.imageMediaId references", () => {
    const groupImageId = new mongoose.Types.ObjectId().toString();

    expect(collectExamMediaIds(examWithGroupConfig({ imageMediaId: groupImageId }))).toContain(
      groupImageId
    );
  });

  it("ignores malformed config.imageMediaId values", () => {
    expect(collectExamMediaIds(examWithGroupConfig({ imageMediaId: "abc" }))).toEqual([]);
    expect(collectExamMediaIds(examWithGroupConfig({ imageMediaId: 42 }))).toEqual([]);
  });
});

describe("collectExamQuestionBuckets", () => {
  it("is skill-aware: only flags and grades skills present in the exam", () => {
    const examObj: RawExamObject = {
      _id: new mongoose.Types.ObjectId(),
      title: "Writing only",
      sections: [
        {
          skill: "writing",
          part: 1,
          title: "Task 1",
          questionGroups: [makeGroup({ groupType: "writing_task_1" })],
        },
      ],
    };

    const buckets = collectExamQuestionBuckets(examObj);

    expect(buckets.hasWriting).toBe(true);
    expect(buckets.hasListening).toBe(false);
    expect(buckets.hasReading).toBe(false);
    expect(buckets.listeningGrouped).toHaveLength(0);
    expect(buckets.readingGrouped).toHaveLength(0);
  });

  it("separates listening and reading questions", () => {
    const examObj: RawExamObject = {
      _id: new mongoose.Types.ObjectId(),
      title: "L/R",
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "L1",
          questionGroups: [makeGroup()],
        },
        {
          skill: "reading",
          part: 1,
          title: "R1",
          questionGroups: [makeGroup()],
        },
      ],
    };

    const buckets = collectExamQuestionBuckets(examObj);

    expect(buckets.hasListening).toBe(true);
    expect(buckets.hasReading).toBe(true);
    expect(buckets.hasWriting).toBe(false);
    expect(buckets.listeningGrouped).toHaveLength(1);
    expect(buckets.readingGrouped).toHaveLength(1);
  });
});

describe("canAccessAttemptResult", () => {
  it("allows admin to access any attempt result", () => {
    expect(
      canAccessAttemptResult("student-123", { id: "admin-1", role: "admin" })
    ).toBe(true);
  });

  it("allows teacher to access any attempt result", () => {
    expect(
      canAccessAttemptResult("student-123", { id: "teacher-1", role: "teacher" })
    ).toBe(true);
  });

  it("allows student to access their own attempt result", () => {
    expect(
      canAccessAttemptResult("student-123", { id: "student-123", role: "student" })
    ).toBe(true);
  });

  it("denies student accessing another student's attempt result", () => {
    expect(
      canAccessAttemptResult("student-123", { id: "student-456", role: "student" })
    ).toBe(false);
  });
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
      status: "in_progress", // will throw EXAM_NOT_SUBMITTED, proving it passed ATTEMPT_NOT_OWNED check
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
      status: "in_progress", // not submitted, will throw EXAM_NOT_SUBMITTED, proving it passed permission check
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
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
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

describe("BUG-05 expired attempt result", () => {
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
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
          toObject: () => ({ _id: examId, title: "T", sections: [] }),
        }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);

    const result = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });

    expect(result.status).toBe("expired");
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
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
          toObject: () => ({ _id: examId, title: "T", sections: [] }),
        }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);

    const studentResult = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });
    expect(studentResult.scores.overallBand).toBeUndefined();

    const adminResult = await getAttemptResult(attemptId.toString(), {
      id: new mongoose.Types.ObjectId().toString(),
      role: "admin",
    });
    expect(adminResult.scores.overallBand).toBe(7);
  });
});

describe("getAttemptResult retake status (TODO G5)", () => {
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
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        toObject: () => ({ _id: examId, title: "Exam 1", status: "published", sections: [] }),
        status: "published",
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);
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
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        toObject: () => ({ _id: examId, title: "Exam 1", status: "published", sections: [] }),
        status: "published",
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);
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
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        toObject: () => ({ _id: examId, title: "Exam 1", status: "published", sections: [] }),
        status: "published",
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);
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
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        toObject: () => ({ _id: examId, title: "Practice Exam", status: "published", kind: "practice", sections: [] }),
        status: "published",
        kind: "practice",
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValue(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(3 as never);

    const result = await getAttemptResult(attemptId.toString(), {
      id: studentOwnerId.toString(),
      role: "student",
    });

    expect(result.canRetake).toBe(true);
    expect(result.attemptsUsed).toBe(3);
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
      .mockResolvedValueOnce(null) // no attempt bound to the assignment
      .mockResolvedValueOnce(freeAttempt as never); // free attempt found by examId

    const result = await startAttempt(studentId, examId, assignmentId);

    expect(result.attemptId).toBe(freeAttempt._id.toString());
    expect(freeAttempt.assignmentId?.toString()).toBe(assignmentId);
    expect(freeAttempt.save).toHaveBeenCalled();
  });
});

describe("question shuffle helpers", () => {
  it("is deterministic for the same seed and preserves all ids", () => {
    const ids = ["a", "b", "c", "d", "e"];

    const first = shuffleQuestionIds(ids, 42);
    const second = shuffleQuestionIds(ids, 42);

    expect(first).toEqual(second);
    expect([...first].sort()).toEqual([...ids].sort());
  });

  it("reorders candidate exam questions according to a stored order", () => {
    const exam: CandidateExam = {
      id: "exam-1",
      title: "Mock",
      sections: [
        {
          skill: "reading",
          part: 1,
          title: "S1",
          instructions: null,
          passageText: null,
          mediaIds: [],
          media: [],
          questionGroups: [
            {
              id: "g1",
              groupType: "summary_completion",
              instructions: "",
              config: {},
              questions: [
                { id: "q1", questionNumber: 1, prompt: "1", points: 1, mediaIds: [], media: [] },
                { id: "q2", questionNumber: 2, prompt: "2", points: 1, mediaIds: [], media: [] },
                { id: "q3", questionNumber: 3, prompt: "3", points: 1, mediaIds: [], media: [] },
              ],
            },
          ],
        },
      ],
    };

    expect(collectCandidateQuestionIds(exam)).toEqual(["q1", "q2", "q3"]);

    const reordered = applyQuestionOrder(exam, ["q3", "q1", "q2"]);
    expect(
      reordered.sections[0].questionGroups[0].questions.map((question) => question.id)
    ).toEqual(["q3", "q1", "q2"]);
    expect(applyQuestionOrder(exam, [])).toBe(exam);
  });

  it("reorders questions inside question groups but keeps group order stable (FIX-09)", () => {
    const exam: CandidateExam = {
      id: "exam-groups",
      title: "Grouped",
      sections: [
        {
          id: "s1",
          skill: "reading",
          part: 1,
          title: "P1",
          instructions: null,
          passageText: null,
          transcript: null,
          mediaIds: [],
          media: [],
          questions: [],
          questionGroups: [
            {
              id: "g1",
              groupType: "summary_completion",
              instructions: "",
              config: {},
              questions: [
                { id: "a", questionNumber: 1, prompt: "", points: 1, mediaIds: [], media: [] },
                { id: "b", questionNumber: 2, prompt: "", points: 1, mediaIds: [], media: [] },
                { id: "c", questionNumber: 3, prompt: "", points: 1, mediaIds: [], media: [] },
              ],
            },
            {
              id: "g2",
              groupType: "summary_completion",
              instructions: "",
              config: {},
              questions: [
                { id: "d", questionNumber: 4, prompt: "", points: 1, mediaIds: [], media: [] },
              ],
            },
          ],
        },
      ],
    };

    const reordered = applyQuestionOrder(exam, ["c", "b", "a", "d"]);
    const groups = reordered.sections[0].questionGroups;

    // Group order must NOT change (templates bind to questionNumber).
    expect(groups.map((group) => group.id)).toEqual(["g1", "g2"]);
    // Within the group, questions follow the shuffled order, numbering intact.
    expect(groups[0].questions.map((q) => q.id)).toEqual(["c", "b", "a"]);
    expect(groups[0].questions.map((q) => q.questionNumber)).toEqual([3, 2, 1]);
  });
});

describe("buildCandidateExam question-group safety (FIX-18)", () => {
  it("whitelists config and never leaks acceptedAnswers/explanation", () => {
    const examStub = {
      toObject: () => ({
        _id: new mongoose.Types.ObjectId(),
        title: "Grouped",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "P1",
            instructions: "Do this",
            passageText: null,
            mediaIds: [],
            questionGroups: [
              {
                _id: new mongoose.Types.ObjectId(),
                groupType: "summary_completion",
                instructions: "",
                config: {
                  options: [{ id: "A", text: "alpha" }],
                  foo: "unknown-key",
                  acceptedAnswers: ["config-leak"],
                },
                questions: [
                  {
                    _id: new mongoose.Types.ObjectId(),
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["secret-answer"],
                    points: 1,
                    explanation: "secret-explanation",
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      }),
    } as unknown as IExam;

    const candidate = buildCandidateExam(examStub);
    const serialized = JSON.stringify(candidate);

    expect(serialized).not.toContain("secret-answer");
    expect(serialized).not.toContain("secret-explanation");
    expect(serialized).not.toContain("config-leak");
    expect(serialized).not.toContain("unknown-key");

    const config = candidate.sections[0].questionGroups[0].config;
    expect(config.options).toBeDefined();
    expect(config.foo).toBeUndefined();
    expect(config.acceptedAnswers).toBeUndefined();
  });
});

describe("stripGroupConfig whitelist (FIX-18)", () => {
  it("keeps only whitelisted display keys", () => {
    const result = stripGroupConfig({
      options: [{ id: "A", text: "a" }],
      maxWords: 3,
      foo: "bar",
    });

    expect(result.options).toBeDefined();
    expect(result.maxWords).toBe(3);
    expect(result.foo).toBeUndefined();
  });

  it("keeps allowChangeAnswer so the candidate UI can lock answers", () => {
    const result = stripGroupConfig({ allowChangeAnswer: false, secret: "x" });

    expect(result.allowChangeAnswer).toBe(false);
    expect(result.secret).toBeUndefined();
  });
});

describe("examMediaPresignTtl", () => {
  it("covers the attempt plus six hours of slack", () => {
    expect(examMediaPresignTtl(60)).toBe(60 * 60 + 6 * 3600);
  });

  it("stays valid for short practice attempts", () => {
    expect(examMediaPresignTtl(10)).toBe(10 * 60 + 6 * 3600);
  });
});

describe("gradeGroupedQuestions word limit (FIX-11)", () => {
  const qId = new mongoose.Types.ObjectId();
  const answers = [{ questionId: qId, value: "one two three" }];

  it("ignores maxWords for non-completion group types", () => {
    const score = gradeGroupedQuestions(answers, [
      {
        _id: qId,
        questionNumber: 1,
        acceptedAnswers: ["one two three"],
        points: 1,
        groupConfig: { maxWords: 2 },
        groupType: "multiple_choice_single",
      },
    ]);

    expect(score).toBe(1);
  });

  it("enforces maxWords for completion group types", () => {
    const score = gradeGroupedQuestions(answers, [
      {
        _id: qId,
        questionNumber: 1,
        acceptedAnswers: ["one two three"],
        points: 1,
        groupConfig: { maxWords: 2 },
        groupType: "summary_completion",
      },
    ]);

    expect(score).toBe(0);
  });
});

describe("gradeGroupedQuestions counts", () => {
  it("returns correct, wrong and blank counts", () => {
    const q1 = new mongoose.Types.ObjectId();
    const q2 = new mongoose.Types.ObjectId();
    const q3 = new mongoose.Types.ObjectId();

    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q1, value: "right" },
        { questionId: q2, value: "wrong" },
      ],
      [
        {
          _id: q1,
          questionNumber: 1,
          acceptedAnswers: ["right"],
          points: 1,
          groupConfig: {},
          groupType: "short_answer",
        },
        {
          _id: q2,
          questionNumber: 2,
          acceptedAnswers: ["correct"],
          points: 1,
          groupConfig: {},
          groupType: "short_answer",
        },
        {
          _id: q3,
          questionNumber: 3,
          acceptedAnswers: ["answer"],
          points: 1,
          groupConfig: {},
          groupType: "short_answer",
        },
      ]
    );

    expect(result).toEqual({
      rawScore: 1,
      correctCount: 1,
      wrongCount: 1,
      blankCount: 1,
    });
  });
});

describe("gradeGroupedQuestions multiple-answer groups", () => {
  const q9 = new mongoose.Types.ObjectId();
  const q10 = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId().toString();

  const questions = [
    {
      _id: q9,
      questionNumber: 9,
      acceptedAnswers: ["A"],
      points: 1,
      groupConfig: {},
      groupType: "multiple_choice_multiple" as const,
      groupId,
    },
    {
      _id: q10,
      questionNumber: 10,
      acceptedAnswers: ["E"],
      points: 1,
      groupConfig: {},
      groupType: "multiple_choice_multiple" as const,
      groupId,
    },
  ];

  it("awards one point per correct letter, whatever the box order", () => {
    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q9, value: "E" },
        { questionId: q10, value: "A" },
      ],
      questions
    );

    expect(result).toEqual({
      rawScore: 2,
      correctCount: 2,
      wrongCount: 0,
      blankCount: 0,
    });
  });

  it("keeps the point for a half-correct pair", () => {
    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q9, value: "A" },
        { questionId: q10, value: "C" },
      ],
      questions
    );

    expect(result).toEqual({
      rawScore: 1,
      correctCount: 1,
      wrongCount: 1,
      blankCount: 0,
    });
  });

  it("does not award the same letter twice", () => {
    const result = gradeGroupedQuestionsDetailed(
      [
        { questionId: q9, value: "A" },
        { questionId: q10, value: "A" },
      ],
      questions
    );

    expect(result).toEqual({
      rawScore: 1,
      correctCount: 1,
      wrongCount: 1,
      blankCount: 0,
    });
  });

  it("grades legacy groups that stored both letters in one box", () => {
    const legacy = [
      {
        _id: q9,
        questionNumber: 9,
        acceptedAnswers: ["A", "E"],
        points: 1,
        groupConfig: {},
        groupType: "multiple_choice_multiple" as const,
        groupId,
      },
    ];

    expect(
      gradeGroupedQuestionsDetailed(
        [{ questionId: q9, value: "E, A" }],
        legacy
      )
    ).toEqual({ rawScore: 1, correctCount: 1, wrongCount: 0, blankCount: 0 });

    expect(
      gradeGroupedQuestionsDetailed(
        [{ questionId: q9, value: "A, C" }],
        legacy
      )
    ).toEqual({ rawScore: 0, correctCount: 0, wrongCount: 1, blankCount: 0 });
  });
});

describe("Practice start, scoring, and resources", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();

  it("allows starting practice exam without assignmentId", async () => {
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      kind: "practice",
      status: "published",
      durationMinutes: 20,
    } as never).mockReturnValueOnce({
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
    // Band score must NOT be calculated for practice in raw mode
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
    // Practice must never calculate bands, even if legacy data says band.
    expect((savedScores as { readingBand?: number }).readingBand).toBeUndefined();
    expect((savedScores as { overallBand?: number }).overallBand).toBeUndefined();
  });

  it("hides rawScore, percentage, and resources when showScoreAfterSubmit is false", async () => {
    const qId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId().toString();

    const mockAttempt = {
      _id: attemptId,
      studentId: studentId,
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

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: examId,
        kind: "practice",
        scoringMode: "raw",
        postSubmissionResources: {
          solutionNotes: "Hidden note",
        },
        toObject: () => ({
          _id: examId,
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
        }),
      }),
    } as never);

    const result = await getAttemptResult(attemptId, { id: studentId, role: "student" });
    // Resources must be hidden
    expect(result.postSubmissionResources).toBeNull();
    // Scores and rawScore/percentage must be hidden
    expect(result.rawScore).toBeUndefined();
    expect(result.percentage).toBeUndefined();
    expect(result.scores).toEqual({});
    // Answer keys must be masked
    expect(result.details[0].acceptedAnswers).toEqual([]);
    expect(result.details[0].isCorrect).toBe(false);
    expect(result.details[0].explanation).toBeNull();
  });
});

describe("result snapshots", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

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

  it("buildResultDetails freezes answers, keys and recomputed totals", () => {
    const questionId = new mongoose.Types.ObjectId();
    const exam = makeExamWithQuestion(questionId);

    const snapshot = buildResultDetails(exam as never, [
      { questionId, value: "london" },
    ]);

    expect(snapshot.questionCount).toBe(1);
    expect(snapshot.totalPoints).toBe(2);
    expect(snapshot.details).toHaveLength(1);
    expect(snapshot.details[0]).toMatchObject({
      questionNumber: 1,
      groupType: "short_answer",
      skill: "listening",
      studentAnswer: "london",
      acceptedAnswers: ["london"],
      isCorrect: true,
      explanation: "capital of the UK",
      prompt: "City?",
    });
  });

  it("buildResultDetails marks blank answers as incorrect", () => {
    const questionId = new mongoose.Types.ObjectId();
    const snapshot = buildResultDetails(
      makeExamWithQuestion(questionId) as never,
      []
    );

    expect(snapshot.details[0].studentAnswer).toBeNull();
    expect(snapshot.details[0].isCorrect).toBe(false);
  });

  it("keeps writing out of the correct/total counts in a practice snapshot", () => {
    const readingId = new mongoose.Types.ObjectId();
    const writingId = new mongoose.Types.ObjectId();
    const exam = {
      _id: new mongoose.Types.ObjectId().toString(),
      sections: [
        {
          skill: "reading",
          questionGroups: [
            {
              groupType: "short_answer",
              config: {},
              questions: [
                { _id: readingId, questionNumber: 1, prompt: "City?", acceptedAnswers: ["london"], points: 1 },
              ],
            },
          ],
        },
        {
          skill: "writing",
          questionGroups: [
            {
              groupType: "writing_task_1",
              config: {},
              questions: [
                { _id: writingId, questionNumber: 1, prompt: "Report", acceptedAnswers: [], points: 1 },
              ],
            },
          ],
        },
      ],
    };

    const snapshot = buildResultDetails(exam as never, [
      { questionId: readingId, value: "london" },
      { questionId: writingId, value: "My essay about the chart." },
    ]);

    // The writing answer is still snapshotted for the teacher, but the score
    // denominator only covers the auto-gradable questions.
    expect(snapshot.details).toHaveLength(2);
    expect(snapshot.questionCount).toBe(1);
    expect(snapshot.totalPoints).toBe(1);
    const writing = snapshot.details.find((d) => d.skill === "writing");
    expect(writing?.studentAnswer).toBe("My essay about the chart.");
    expect(writing?.mediaIds).toEqual([]);
    expect(writing?.points).toBe(1);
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
      .mockImplementationOnce(
        (_filter: unknown, update: unknown) => {
          savedSet = (update as { $set: Record<string, unknown> }).$set;
          return {
            _id: attempt._id,
            status: "submitted",
            scores: savedSet.scores,
            resultDetails: savedSet.resultDetails,
            questionCount: savedSet.questionCount,
            totalPoints: savedSet.totalPoints,
          } as never;
        }
      );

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

  it("getAttemptResult prefers the snapshot over the live exam", async () => {
    const questionId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId().toString();
    const examId = new mongoose.Types.ObjectId();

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

    // Live exam was edited after submission: the key no longer matches.
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: examId,
        kind: "practice",
        scoringMode: "raw",
        toObject: () => ({
          _id: examId,
          sections: [
            {
              skill: "listening",
              questionGroups: [
                {
                  groupType: "short_answer",
                  questions: [
                    {
                      _id: questionId,
                      questionNumber: 1,
                      acceptedAnswers: ["paris"],
                      points: 2,
                      explanation: "new explanation",
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    } as never);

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

  it("getAttemptRevision returns the live content revision", async () => {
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
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue({ contentRevision: 7 }),
    } as never);

    const result = await getAttemptRevision(attemptId, studentId);

    expect(result.revision).toBe(7);
    expect(result.status).toBe("in_progress");
    expect(result.remainingSeconds).toBeGreaterThan(0);
  });
});

describe("YouPass Free vs Premium practice gating & resources locking (Item 7)", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();
  const prevPremiumFlag = env.ENABLE_PREMIUM_TIERS;

  beforeEach(() => {
    vi.restoreAllMocks();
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
      select: vi.fn().mockResolvedValue({ role: "student", accountTier: "free" }),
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

    // Assigned homework bypasses Premium standalone lock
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

  it("strips postSubmissionResources and review transcript in Free mode but reveals them in Premium mode", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const resources = {
      solutionVideoUrl: "https://youtu.be/secret",
      solutionNotes: "Ghi chú chi tiết",
    };

    // 1. Free mode attempt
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
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Listening T1",
          kind: "practice",
          status: "published",
          postSubmissionResources: resources,
          sections: [],
          toObject: () => ({ _id: new mongoose.Types.ObjectId(examId), sections: [] }),
        }),
      }),
    } as never);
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

    // 2. Review in Free mode strips transcript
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
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Listening T1",
          kind: "practice",
          status: "published",
          postSubmissionResources: resources,
          sections: [],
          toObject: () => ({ _id: new mongoose.Types.ObjectId(examId), sections: [] }),
        }),
      }),
    } as never);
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

  it("bypasses Free vs Premium gating and resource locking when ENABLE_PREMIUM_TIERS is false", async () => {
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
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(examId),
          title: "Listening T1",
          kind: "practice",
          status: "published",
          postSubmissionResources: resources,
          sections: [],
          toObject: () => ({ _id: new mongoose.Types.ObjectId(examId), sections: [] }),
        }),
      }),
    } as never);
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
});

describe("M1-BE-2 fixes: concurrency claim/rollback, class access, BE-HIGH-03/05/10/11 & my attempts", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId().toString();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("finalizeAttempt grades fresh answers from atomic claim and rolls back isSubmitting on error (BE-CRIT-01)", async () => {
    const qId = new mongoose.Types.ObjectId();
    const staleAttempt = {
      _id: new mongoose.Types.ObjectId(),
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: new mongoose.Types.ObjectId(examId),
      status: "in_progress",
      answers: [], // stale in-memory answers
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

    // Atomic claim returns the newly autosaved answer from DB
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

    // Rollback on failure after claim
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

  it("allows teacher of student's class to view getAttemptResult on unowned exam (BE-HIGH-02)", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const attemptId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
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
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: examId,
          title: "Unowned Exam",
          kind: "practice",
          status: "published",
          toObject: () => ({ _id: examId, sections: [] }),
        }),
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);

    const res = await getAttemptResult(attemptId, { id: teacherId, role: "teacher" });
    expect(res.attemptId).toBe(attemptId);
  });

  it("excludes writing from startAttempt questionCount/totalPoints and preserves 0 in getAttemptResult (BE-HIGH-10)", async () => {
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

    // Writing-only getAttemptResult preserves 0/0
    const attemptId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId: new mongoose.Types.ObjectId(studentId),
        status: "submitted",
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: null,
        answers: [],
        scores: {},
        questionCount: 0,
        totalPoints: 0,
        resultDetails: [
          {
            questionId: writingQ._id,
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
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockResolvedValue({
          _id: examId,
          title: "Writing Only",
          kind: "practice",
          status: "published",
        }),
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const writingResult = await getAttemptResult(attemptId, {
      id: studentId,
      role: "student",
    });
    expect(writingResult.questionCount).toBe(0);
    expect(writingResult.totalPoints).toBe(0);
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

    // Active attempt with different assignmentId throws ConflictError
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
      .mockResolvedValueOnce(null as never) // no in_progress for assignB
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        examId: new mongoose.Types.ObjectId(examId),
        assignmentId: new mongoose.Types.ObjectId(assignA),
        status: "in_progress",
        expiresAt: new Date(Date.now() + 60_000),
      } as never);

    await expect(startAttempt(studentId, examId, assignB)).rejects.toThrow(ConflictError);

    // Expired in_progress attempt auto-finalizes and triggers maxAttempts re-check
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
    } as never);
    vi.spyOn(AttemptModel, "countDocuments")
      .mockResolvedValueOnce(0 as never) // before auto-finalize
      .mockResolvedValueOnce(1 as never); // after auto-finalize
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

  it("populates question-level mediaIds with originalName via loadPopulatedExam & presignMediaMap (BE-HIGH-05)", async () => {
    const qMediaId = new mongoose.Types.ObjectId();
    const qMediaDoc = {
      _id: qMediaId,
      key: "images/q-chart.png",
      type: "image" as const,
      originalName: "q-chart.png",
    };

    const populateMock = vi.fn().mockResolvedValue({
      _id: new mongoose.Types.ObjectId(examId),
      title: "Populated Exam",
      durationMinutes: 60,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "writing",
          part: 1,
          title: "Task 1",
          mediaIds: [],
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "writing_task_1",
              instructions: "Write",
              config: {},
              questions: [
                {
                  _id: new mongoose.Types.ObjectId(),
                  questionNumber: 1,
                  prompt: "Prompt",
                  points: 1,
                  mediaIds: [qMediaDoc],
                },
              ],
            },
          ],
        },
      ],
    });
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: populateMock,
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([qMediaDoc]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValueOnce(
      "https://cdn.example.com/presigned/q-chart.png"
    );

    const populated = await loadPopulatedExam(examId);
    expect(populateMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        { path: "sections.questionGroups.questions.mediaIds", model: "Media" },
      ])
    );
    const urlMap = await presignMediaMap(populated, 3600);
    const candidate = buildCandidateExam(populated, urlMap);
    expect(candidate.sections[0].questionGroups[0].questions[0].media).toEqual([
      {
        id: qMediaId.toString(),
        url: "https://cdn.example.com/presigned/q-chart.png",
        type: "image",
        originalName: "q-chart.png",
      },
    ]);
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
});
