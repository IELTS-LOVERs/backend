import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import * as minioConfig from "../../config/minio.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import * as attemptRisk from "../anti-cheat/attempt-risk.js";
import { ExamEventModel } from "../anti-cheat/exam-event.model.js";
import { ClassModel } from "../classes/class.model.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel } from "../users/user.model.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
import { WritingRevisionModel } from "../writing-revisions/writing-revision.model.js";
import { GradingClaimModel } from "./grading-claim.model.js";
import { WritingReviewModel } from "./writing-review.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { InAppNotificationModel } from "../notifications/notification.model.js";
import { PlacementInvitationModel } from "../placement/placement-invitation.model.js";
import { PlacementResultModel } from "../placement/placement-result.model.js";
import {
  assertTeacherOwnsAttempt,
  canTeacherGradeAttempt,
  countWords,
  getAttemptForGrading,
  getPendingWritingSubmissions,
  gradeWriting,
} from "./grading.service.js";

function mockEmptyPendingQueue() {
  vi.spyOn(ExamModel, "find").mockReturnValueOnce({
    select: vi.fn().mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue([]),
    }),
  } as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("countWords", () => {
  it("returns 0 for empty or blank strings", () => {
    expect(countWords("")).toBe(0);
    expect(countWords("   ")).toBe(0);
    expect(countWords("\n\t  \n")).toBe(0);
  });

  it("counts words separated by spaces, newlines and repeated whitespace", () => {
    expect(countWords("The quick brown fox")).toBe(4);
    expect(countWords("  hello\n\nworld\tagain  ")).toBe(3);
  });
});

describe("canTeacherGradeAttempt", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const otherTeacherId = new mongoose.Types.ObjectId().toString();
  const strangerId = new mongoose.Types.ObjectId().toString();

  const attempt = {
    examId: {
      _id: new mongoose.Types.ObjectId(),
      createdBy: new mongoose.Types.ObjectId(teacherId),
    },
    assignmentId: {
      _id: new mongoose.Types.ObjectId(),
      teacherId: new mongoose.Types.ObjectId(otherTeacherId),
    },
  };

  it("lets admins grade any attempt", () => {
    expect(canTeacherGradeAttempt({ examId: null }, strangerId, "admin")).toBe(true);
  });

  it("lets the exam owner grade", () => {
    expect(canTeacherGradeAttempt(attempt, teacherId, "teacher")).toBe(true);
  });

  it("lets the assignment owner grade even when the exam belongs to someone else", () => {
    expect(canTeacherGradeAttempt(attempt, otherTeacherId, "teacher")).toBe(true);
  });

  it("rejects a teacher with no ownership", () => {
    expect(canTeacherGradeAttempt(attempt, strangerId, "teacher")).toBe(false);
  });

  it("throws ForbiddenError through assertTeacherOwnsAttempt", () => {
    expect(() => assertTeacherOwnsAttempt(attempt, strangerId, "teacher")).toThrow(
      ForbiddenError
    );
  });
});

describe("gradeWriting", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const attemptId = new mongoose.Types.ObjectId().toString();

  beforeEach(() => {
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingRevisionModel, "find").mockReturnValue({
      lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
  });

  it.each([{ examKind: "practice" }, { scoringMode: "raw" }])(
    "stores distinct rubric values but clears an old contaminated Practice overall for %j",
    async (mode) => {
      const mockAttempt = {
        ...mode,
        _id: attemptId, studentId: new mongoose.Types.ObjectId(), status: "submitted",
        examId: { createdBy: new mongoose.Types.ObjectId(teacherId) },
        scores: { overallBand: 8, listeningRaw: 15 }, save: vi.fn(),
      };
      vi.spyOn(AttemptModel, "findById").mockReturnValue({
        populate: vi.fn().mockResolvedValue(mockAttempt),
      } as never);
      vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      const persist = vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
      } as never);
      mockEmptyPendingQueue();
      const task1 = { score: 6, criteria: { ta: 5.5, cc: 6, lr: 6.5, gra: 7 } };
      const task2 = { score: 7, criteria: { tr: 6, cc: 6.5, lr: 7, gra: 7.5 } };
      await gradeWriting({ attemptId, task1, task2, errorTags: ["word_repetition"] }, teacherId, "teacher");
      expect(persist).toHaveBeenCalledWith(
        { attemptId }, { $set: expect.objectContaining({ task1, task2, errorTags: ["word_repetition"] }) },
        expect.objectContaining({ runValidators: true, returnDocument: "after" })
      );
      expect(mockAttempt.scores.overallBand).toBeUndefined();
      expect(mockAttempt.scores).not.toHaveProperty("writingBand");
      expect(mockAttempt.scores.listeningRaw).toBe(15);
      expect(mockAttempt.save).toHaveBeenCalledOnce();
    }
  );

  it("calculates overall score when only task 1 is provided", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId) },
      scores: {},
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    mockEmptyPendingQueue();

    const result = await gradeWriting(
      {
        attemptId,
        task1: { score: 6.5, comment: "Good task 1" },
      },
      teacherId,
      "teacher"
    );

    expect(result.overallWritingScore).toBe(6.5);
    expect(result.task1Score).toBe(6.5);
    expect(result.task2Score).toBeUndefined();
    expect(result.nextPendingAttemptId).toBeNull();
    expect(mockAttempt.scores.writingTask1Band).toBe(6.5);
    expect(mockAttempt.scores.writingBand).toBe(6.5);
  });

  it("calculates overall score when only task 2 is provided", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId) },
      scores: {},
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    mockEmptyPendingQueue();

    const result = await gradeWriting(
      {
        attemptId,
        task2: { score: 7.0, comment: "Good task 2" },
      },
      teacherId,
      "teacher"
    );

    expect(result.overallWritingScore).toBe(7.0);
    expect(result.task2Score).toBe(7.0);
    expect(result.task1Score).toBeUndefined();
    expect(mockAttempt.scores.writingTask2Band).toBe(7.0);
    expect(mockAttempt.scores.writingBand).toBe(7.0);
  });

  it("calculates overall score when both tasks are provided", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId) },
      scores: {},
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    mockEmptyPendingQueue();

    const result = await gradeWriting(
      {
        attemptId,
        task1: { score: 6.0 },
        task2: { score: 7.0 },
      },
      teacherId,
      "teacher"
    );

    // Task 1 weight 1, Task 2 weight 2: (6.0 + 14.0) / 3 = 6.666 -> rounded to 6.5
    expect(result.overallWritingScore).toBe(6.5);
    expect(result.task1Score).toBe(6.0);
    expect(result.task2Score).toBe(7.0);
  });

  it("merges sequential Task 1 -> Task 2 grades and preserves generalFeedback when omitted (BE-CRIT-03)", async () => {
    const mockAttempt = {
      _id: attemptId,
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId) },
      scores: { writingTask1Band: 5.0, writingBand: 5.0 },
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        task1: { score: 5.0, comment: "Task 1 comment" },
        generalFeedback: "Existing overall note",
      }),
    } as never);

    let capturedSet: Record<string, unknown> | undefined;
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockImplementationOnce(
      (_filter: unknown, update: unknown) => {
        capturedSet = (update as { $set: Record<string, unknown> }).$set;
        return Promise.resolve({
          _id: new mongoose.Types.ObjectId(),
        }) as never;
      }
    );
    mockEmptyPendingQueue();

    const result = await gradeWriting(
      {
        attemptId,
        task2: { score: 8.0, comment: "Great essay" },
      },
      teacherId,
      "teacher"
    );

    // (5.0 + 8.0 * 2) / 3 = 7.0
    expect(result.overallWritingScore).toBe(7.0);
    expect(result.task1Score).toBe(5.0);
    expect(result.task2Score).toBe(8.0);
    expect(mockAttempt.scores.writingTask1Band).toBe(5.0);
    expect(mockAttempt.scores.writingTask2Band).toBe(8.0);
    expect(mockAttempt.scores.writingBand).toBe(7.0);
    expect("generalFeedback" in (capturedSet ?? {})).toBe(false);
  });

  it("returns nextPendingAttemptId when another writing attempt remains in queue", async () => {
    const nextPendingId = new mongoose.Types.ObjectId();
    const writingExamId = new mongoose.Types.ObjectId();
    const mockAttempt = {
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId) },
      scores: {},
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: writingExamId, title: "Writing 1", createdBy: new mongoose.Types.ObjectId(teacherId) },
        ]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: nextPendingId },
    ] as never);

    const result = await gradeWriting(
      { attemptId, task1: { score: 6.5 } },
      teacherId,
      "teacher"
    );

    expect(result.nextPendingAttemptId).toBe(nextPendingId.toString());
  });

  it("invokes refreshAttemptRiskScore after save for mock attempts and skips it for practice/raw attempts", async () => {
    const startedAt = new Date("2026-11-28T08:00:00Z");
    const expiresAt = new Date("2026-11-28T09:00:00Z");
    const mockAttempt = {
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examKind: "mock",
      startedAt,
      expiresAt,
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId), kind: "mock", scoringMode: "band" },
      scores: { listeningBand: 6.5, readingBand: 6.5 },
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    const riskSpy = vi.spyOn(attemptRisk, "refreshAttemptRiskScore").mockResolvedValueOnce(false);
    mockEmptyPendingQueue();

    await gradeWriting({ attemptId, task1: { score: 7.0 } }, teacherId, "teacher");

    expect(mockAttempt.save).toHaveBeenCalledOnce();
    expect(riskSpy).toHaveBeenCalledOnce();
    expect(riskSpy).toHaveBeenCalledWith(mockAttempt, 60);
    expect(mockAttempt.save.mock.invocationCallOrder[0]).toBeLessThan(
      riskSpy.mock.invocationCallOrder[0]
    );

    const practiceAttempt = {
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examKind: "practice",
      scoringMode: "raw",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId), kind: "practice", scoringMode: "raw", durationMinutes: 30 },
      scores: {},
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(practiceAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    mockEmptyPendingQueue();

    await gradeWriting({ attemptId, task1: { score: 6.0 } }, teacherId, "teacher");
    expect(riskSpy).toHaveBeenCalledTimes(1);
  });

  it("triggers SCORE_SPIKE and CROSS_SIGNAL when gradeWriting pushes mock overallBand >= baseline + 1.5 with PASTE events", async () => {
    const startedAt = new Date("2026-11-28T08:00:00Z");
    const submittedAt = new Date("2026-11-28T08:45:00Z");
    const studentId = new mongoose.Types.ObjectId();
    const attemptObjId = new mongoose.Types.ObjectId(attemptId);
    const attemptPlain = {
      _id: attemptObjId,
      studentId,
      status: "submitted" as const,
      examKind: "mock" as const,
      scoringMode: "band" as const,
      skills: ["listening", "reading", "writing"],
      startedAt,
      submittedAt,
      totalPoints: 80,
      scores: { listeningBand: 8.0, readingBand: 8.0, listeningRaw: 35, readingRaw: 35 } as {
        listeningBand?: number;
        readingBand?: number;
        writingTask1Band?: number;
        writingTask2Band?: number;
        writingBand?: number;
        overallBand?: number;
        listeningRaw?: number;
        readingRaw?: number;
      },
      sameQuestionWordJumps: [],
    };
    const mockAttempt = {
      ...attemptPlain,
      examId: {
        createdBy: new mongoose.Types.ObjectId(teacherId),
        kind: "mock",
        scoringMode: "band",
        durationMinutes: 60,
      },
      save: vi.fn().mockResolvedValue(undefined),
      toObject: () => ({ ...attemptPlain, scores: { ...attemptPlain.scores } }),
    };

    const readyStateSpy = vi.spyOn(mongoose.connection, "readyState", "get").mockReturnValue(1);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(ExamEventModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { type: "PASTE", timestamp: new Date("2026-11-28T08:25:00Z"), metadata: { skill: "writing", pastedLength: 180 } },
        ]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue([
              { scores: { overallBand: 6.0 } },
              { scores: { overallBand: 6.0 } },
            ]),
          }),
        }),
      }),
    } as never);
    const updateOneSpy = vi.spyOn(AttemptModel, "updateOne").mockResolvedValueOnce({
      acknowledged: true,
    } as never);
    vi.spyOn(WritingRevisionModel, "updateMany").mockResolvedValueOnce({
      modifiedCount: 0,
    } as never);
    mockEmptyPendingQueue();

    const result = await gradeWriting(
      { attemptId, task1: { score: 8.0 }, task2: { score: 8.0 } },
      teacherId,
      "teacher"
    );

    expect(readyStateSpy).toHaveBeenCalled();
    expect(result.attemptOverallBand).toBe(8.0);
    expect(updateOneSpy).toHaveBeenCalledOnce();
    const pipeline = updateOneSpy.mock.calls[0]?.[1] as Array<{
      $set: {
        suspicious: boolean;
        antiCheatReview: { $mergeObjects: [unknown, unknown, { $literal: Record<string, unknown> }] };
      };
    }>;
    const setStage = pipeline[0].$set;
    const literal = setStage.antiCheatReview.$mergeObjects[2].$literal as {
      riskScore: number;
      riskTier: string;
      reasonTags: string[];
      riskContributions: Array<{ code: string; points: number }>;
      studentBaselineBand: number;
    };
    expect(setStage.suspicious).toBe(true);
    expect(literal.riskScore).toBe(55);
    expect(literal.riskTier).toBe("medium");
    expect(literal.studentBaselineBand).toBe(6);
    expect(literal.reasonTags).toEqual(expect.arrayContaining(["PASTE_WRITING_OR_LARGE", "SCORE_SPIKE"]));
    expect(literal.riskContributions).toEqual(
      expect.arrayContaining([
        { code: "PASTE_CONTENT", points: 35 },
        { code: "CROSS_SIGNAL", points: 20 },
      ])
    );
  });
});

describe("getAttemptForGrading (promptDoc & media contract)", () => {
  beforeEach(() => {
    vi.spyOn(ClassModel, "findOne").mockReturnValue({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(null) }),
    } as never);
    vi.spyOn(WritingReviewModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(), lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingRevisionModel, "find").mockReturnValue({
      lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
  });
  const teacherId = new mongoose.Types.ObjectId().toString();
  const attemptId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("returns promptDoc and presigned media from resultDetails snapshot", async () => {
    const mediaId = new mongoose.Types.ObjectId();
    const promptDoc = {
      type: "doc" as const,
      content: [{ type: "paragraph", content: [{ type: "text", text: "Snapshot Task 1" }] }],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Alice" },
        examId: { _id: examId, title: "Writing Exam", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [],
        resultDetails: [
          {
            questionId: new mongoose.Types.ObjectId(),
            groupType: "writing_task_1",
            skill: "writing",
            studentAnswer: "Essay content here",
            prompt: "Describe the chart",
            promptDoc,
            mediaIds: [mediaId],
          },
        ],
      }),
    } as never);

    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: mediaId, key: "images/chart.png", type: "image", originalName: "chart.png" },
        ]),
      }),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValueOnce(
      "https://cdn.example.com/presigned/chart.png"
    );
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    mockEmptyPendingQueue();

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(view.writingTasks).toHaveLength(1);
    expect(view.writingTasks[0].promptDoc).toEqual(promptDoc);
    expect(view.writingTasks[0].media).toEqual([
      {
        id: mediaId.toString(),
        url: "https://cdn.example.com/presigned/chart.png",
        type: "image",
        originalName: "chart.png",
      },
    ]);
  });

  it("falls back to live ExamModel for legacy attempts without promptDoc/mediaIds in snapshot", async () => {
    const groupImageId = new mongoose.Types.ObjectId();
    const qMediaId = new mongoose.Types.ObjectId();
    const sectionMediaId = new mongoose.Types.ObjectId();
    const q1Id = new mongoose.Types.ObjectId();
    const promptDoc = {
      type: "doc" as const,
      content: [{ type: "paragraph", content: [{ type: "text", text: "Live Task 1" }] }],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Bob" },
        examId: { _id: examId, title: "Legacy Exam", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [{ questionId: q1Id, value: "Bob essay" }],
        resultDetails: [],
      }),
    } as never);

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          sections: [
            {
              skill: "writing",
              mediaIds: [sectionMediaId],
              questionGroups: [
                {
                  groupType: "writing_task_1",
                  config: { imageMediaId: groupImageId.toString() },
                  questions: [
                    {
                      _id: q1Id,
                      prompt: "Chart prompt",
                      promptDoc,
                      mediaIds: [qMediaId],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    } as never);

    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: groupImageId, key: "images/g.png", type: "image", originalName: "g.png" },
          { _id: qMediaId, key: "images/q.png", type: "image", originalName: "q.png" },
          { _id: sectionMediaId, key: "images/s.png", type: "image", originalName: "s.png" },
        ]),
      }),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValue(
      "https://cdn.example.com/presigned/media.png"
    );
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    mockEmptyPendingQueue();

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(view.writingTasks).toHaveLength(1);
    expect(view.writingTasks[0].promptDoc).toEqual(promptDoc);
    expect(view.writingTasks[0].media.map((m) => m.id)).toEqual([
      groupImageId.toString(),
      qMediaId.toString(),
      sectionMediaId.toString(),
    ]);
  });

  it("does not call ExamModel.findById when a post-upgrade text-only Writing snapshot has mediaIds: []", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Dana" },
        examId: { _id: examId, title: "Writing Task 2", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [],
        resultDetails: [
          {
            questionId: new mongoose.Types.ObjectId(),
            groupType: "writing_task_2",
            skill: "writing",
            studentAnswer: "Some people think that...",
            prompt: "Discuss both views.",
            promptDoc: null,
            mediaIds: [],
          },
        ],
      }),
    } as never);

    const findExamSpy = vi.spyOn(ExamModel, "findById");
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    mockEmptyPendingQueue();

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(findExamSpy).not.toHaveBeenCalled();
    expect(view.writingTasks).toHaveLength(1);
    expect(view.writingTasks[0]).toMatchObject({
      task: 2,
      prompt: "Discuss both views.",
      promptDoc: null,
      media: [],
      studentContent: "Some people think that...",
      wordCount: 4,
    });
  });

  it("falls back to live ExamModel when a legacy Writing snapshot item lacks mediaIds (undefined)", async () => {
    const q1Id = new mongoose.Types.ObjectId();
    const chartId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Evan" },
        examId: { _id: examId, title: "Legacy Snapshot", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [],
        resultDetails: [
          {
            questionId: q1Id,
            groupType: "writing_task_1",
            skill: "writing",
            studentAnswer: "Legacy essay",
            prompt: "Old prompt",
          },
        ],
      }),
    } as never);

    const findExamSpy = vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          sections: [
            {
              skill: "writing",
              questionGroups: [
                {
                  groupType: "writing_task_1",
                  config: { imageMediaId: chartId.toString() },
                  questions: [{ _id: q1Id, prompt: "Old prompt", mediaIds: [] }],
                },
              ],
            },
          ],
        }),
      }),
    } as never);

    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: chartId, key: "images/legacy.png", type: "image", originalName: "legacy.png" },
        ]),
      }),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValueOnce(
      "https://cdn.example.com/presigned/legacy.png"
    );
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    mockEmptyPendingQueue();

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(findExamSpy).toHaveBeenCalledTimes(1);
    expect(view.writingTasks[0].media.map((m) => m.id)).toEqual([chartId.toString()]);
  });

  it("returns examTitle, submittedAt, suspicious, existingReview, and adjacentPending metadata", async () => {
    const prevId = new mongoose.Types.ObjectId();
    const nextId = new mongoose.Types.ObjectId();
    const submittedAt = new Date("2026-11-26T10:00:00Z");

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        submittedAt,
        suspicious: true,
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Fiona" },
        examId: { _id: examId, title: "Mock Writing 09", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [],
        resultDetails: [
          {
            questionId: new mongoose.Types.ObjectId(),
            groupType: "writing_task_1",
            skill: "writing",
            studentAnswer: "Fiona task 1",
            prompt: "Prompt 1",
            promptDoc: null,
            mediaIds: [],
          },
        ],
      }),
    } as never);

    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        task1: { score: 6.5, comment: "Clear overview" },
        generalFeedback: "Good structure",
      }),
    } as never);

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: examId, title: "Mock Writing 09", createdBy: new mongoose.Types.ObjectId(teacherId) },
        ]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: prevId },
      { _id: attemptId },
      { _id: nextId },
    ] as never);

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(view.examTitle).toBe("Mock Writing 09");
    expect(view.submittedAt).toEqual(submittedAt);
    expect(view.suspicious).toBe(true);
    expect(view.existingReview).toEqual({
      task1: { score: 6.5, comment: "Clear overview" },
      generalFeedback: "Good structure",
    });
    expect(view.adjacentPending).toEqual({
      prevId: prevId.toString(),
      nextId: nextId.toString(),
      remainingCount: 3,
    });
  });

  it("returns prevId: null and nextId as first pending item when current attempt is already graded", async () => {
    const firstPending = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        status: "submitted",
        submittedAt: new Date("2026-11-26T10:00:00Z"),
        suspicious: false,
        studentId: { _id: new mongoose.Types.ObjectId(), fullName: "Grace" },
        examId: { _id: examId, title: "Mock Writing 10", createdBy: new mongoose.Types.ObjectId(teacherId) },
        assignmentId: null,
        answers: [],
        resultDetails: [
          {
            questionId: new mongoose.Types.ObjectId(),
            groupType: "writing_task_2",
            skill: "writing",
            studentAnswer: "Grace essay",
            prompt: "Prompt 2",
            promptDoc: null,
            mediaIds: [],
          },
        ],
      }),
    } as never);

    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({ task2: { score: 7.0 } }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: examId, title: "Mock Writing 10", createdBy: new mongoose.Types.ObjectId(teacherId) },
        ]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: firstPending },
    ] as never);

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(view.adjacentPending).toEqual({
      prevId: null,
      nextId: firstPending.toString(),
      remainingCount: 1,
    });
  });
});

describe("getPendingWritingSubmissions", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  beforeEach(() => {
    vi.spyOn(GradingClaimModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
  });

  it("returns empty result when no exams have writing skill", async () => {
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    const result = await getPendingWritingSubmissions(teacherId, "teacher");

    expect(result.items).toHaveLength(0);
    expect(result.totalPending).toBe(0);
  });

  it("uses AttemptModel.aggregate $lookup + $facet for unreviewed pending writing submissions (BE-MED-08)", async () => {
    const examId1 = new mongoose.Types.ObjectId();
    const examId2 = new mongoose.Types.ObjectId();
    const attemptId1 = new mongoose.Types.ObjectId();

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: examId1, title: "Writing Test 1", createdBy: new mongoose.Types.ObjectId(teacherId) },
          { _id: examId2, title: "Writing Test 2", createdBy: new mongoose.Types.ObjectId() },
        ]),
      }),
    } as never);

    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    let capturedPipeline: Array<Record<string, unknown>> | undefined;
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce((pipeline: unknown) => {
      capturedPipeline = pipeline as Array<Record<string, unknown>>;
      return Promise.resolve([
        {
          metadata: [{ totalPending: 2 }],
          items: [
            {
              _id: attemptId1,
              examId: examId1,
              submittedAt: new Date("2026-09-01"),
              suspicious: false,
              student: { fullName: "Alice", email: "alice@test.com" },
            },
          ],
        },
      ]) as never;
    });

    const result = await getPendingWritingSubmissions(teacherId, "teacher", {
      page: 1,
      limit: 1,
    });

    expect(result.totalPending).toBe(2);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      attemptId: attemptId1.toString(),
      studentName: "Alice",
      examTitle: "Writing Test 1",
      hasSuspiciousActivity: false,
    });
    expect(capturedPipeline?.some((stage) => "$lookup" in stage)).toBe(true);
    expect(capturedPipeline?.some((stage) => "$facet" in stage)).toBe(true);
  });

  it("lets admin view all pending writing submissions without teacher ownership check", async () => {
    const examId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: examId, title: "Admin Writing Exam", createdBy: new mongoose.Types.ObjectId() },
        ]),
      }),
    } as never);

    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      {
        metadata: [{ totalPending: 1 }],
        items: [
          {
            _id: attemptId,
            examId,
            submittedAt: new Date("2026-09-05"),
            suspicious: false,
            student: { fullName: "Charlie", email: "charlie@test.com" },
          },
        ],
      },
    ] as never);

    const result = await getPendingWritingSubmissions("admin-id", "admin");

    expect(result.totalPending).toBe(1);
    expect(result.items[0].studentName).toBe("Charlie");
  });

  it("filters pending writing by classId, examId, suspicious, and search while preserving teacher scopeOr under $and", async () => {
    const examId1 = new mongoose.Types.ObjectId();
    const examId2 = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const student1 = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: classId,
          teacherId: new mongoose.Types.ObjectId(teacherId),
          students: [student1],
        }),
      }),
    } as never);

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: examId1, title: "Cam 18 Writing", createdBy: new mongoose.Types.ObjectId(teacherId) },
          { _id: examId2, title: "Other Writing", createdBy: new mongoose.Types.ObjectId() },
        ]),
      }),
    } as never);

    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: student1 }]),
      }),
    } as never);

    let capturedPipeline: Array<Record<string, unknown>> | undefined;
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce((pipeline: unknown) => {
      capturedPipeline = pipeline as Array<Record<string, unknown>>;
      return Promise.resolve([{ metadata: [{ totalPending: 0 }], items: [] }]) as never;
    });

    await getPendingWritingSubmissions(teacherId, "teacher", {
      classId: classId.toString(),
      examId: examId1.toString(),
      suspicious: "true",
      search: "Cam",
    });

    const matchStage = capturedPipeline?.[0]?.$match as {
      $and?: Array<Record<string, unknown>>;
    };
    expect(Array.isArray(matchStage.$and)).toBe(true);
    expect(matchStage.$and).toEqual(
      expect.arrayContaining([
        { examId: examId1 },
        { studentId: { $in: [student1] } },
        { suspicious: true },
        { $or: [{ examId: { $in: [examId1] } }] },
        { $or: [{ studentId: { $in: [student1] } }, { examId: { $in: [examId1] } }] },
      ])
    );

    const facetStage = capturedPipeline?.find((s) => "$facet" in s)?.$facet as {
      items: Array<Record<string, unknown>>;
    };
    expect(facetStage.items[0]).toEqual({ $sort: { submittedAt: 1, _id: 1 } });
  });

  it("rejects unauthorized classId and missing classId in getPendingWritingSubmissions", async () => {
    const classId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) }),
    } as never);
    await expect(
      getPendingWritingSubmissions(teacherId, "teacher", { classId })
    ).rejects.toThrow(NotFoundError);

    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: new mongoose.Types.ObjectId(classId),
          teacherId: new mongoose.Types.ObjectId(),
          students: [],
        }),
      }),
    } as never);
    await expect(
      getPendingWritingSubmissions(teacherId, "teacher", { classId })
    ).rejects.toThrow(ForbiddenError);
  });
});

describe("BE-6B grading integration (revision & aiFeedback + publishedToStudent)", () => {
  it("includes revision and aiFeedback summary in getAttemptForGrading and publishes revisions on gradeWriting", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const q1Id = new mongoose.Types.ObjectId();
    const now = new Date("2026-12-07T00:00:00Z");

    const mockAttempt = {
      _id: attemptId,
      studentId: { _id: studentId, fullName: "Student One" },
      status: "submitted",
      examId: { _id: examId, title: "Writing Exam", createdBy: new mongoose.Types.ObjectId(teacherId) },
      assignmentId: null,
      answers: [],
      scores: {},
      save: vi.fn().mockResolvedValue(undefined),
      resultDetails: [
        {
          questionId: q1Id,
          groupType: "writing_task_1",
          skill: "writing",
          studentAnswer: "Task 1 essay.",
          prompt: "Prompt 1",
          promptDoc: null,
          mediaIds: [],
        },
      ],
    };

    vi.spyOn(mongoose.connection, "readyState", "get").mockReturnValue(1);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    mockEmptyPendingQueue();
    vi.spyOn(ClassModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) }),
    } as never);
    vi.spyOn(WritingReviewModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingRevisionModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue([
        {
          _id: new mongoose.Types.ObjectId(),
          attemptId,
          questionId: q1Id,
          task: 1,
          studentId,
          baseText: "Task 1 essay.",
          baseHash: "h1",
          docJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Task 1 essay." }] }] },
          suggestions: [],
          version: 2,
          publishedToStudent: false,
        },
      ]),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        status: "succeeded",
        overallWritingScore: 6.5,
        tasks: [],
        runCount: 1,
        updatedAt: now,
      }),
    } as never);

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(view.revision?.task1?.version).toBe(2);
    expect(view.aiFeedback).toMatchObject({
      status: "succeeded",
      overallWritingScore: 6.5,
      runCount: 1,
      updatedAt: now,
    });

    // Now test gradeWriting sets publishedToStudent: true on WritingRevisionModel
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    const updateManySpy = vi
      .spyOn(WritingRevisionModel, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    vi.spyOn(attemptRisk, "refreshAttemptRiskScore").mockResolvedValueOnce(false);
    mockEmptyPendingQueue();

    await gradeWriting(
      { attemptId: attemptId.toString(), task1: { score: 6.5 } },
      teacherId,
      "teacher"
    );

    expect(updateManySpy).toHaveBeenCalledWith(
      { attemptId },
      { $set: { publishedToStudent: true } }
    );
  });

  it("omits numeric Band score from notifyUser on gradeWriting when placement attempt has visibleToStudent=false or showScoreAfterSubmit=false", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    const placementAttempt = {
      _id: attemptId,
      studentId,
      status: "submitted",
      examKind: "mock",
      examPurpose: "placement",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId), kind: "mock", purpose: "placement" },
      assignmentId: null,
      scores: {},
      save: vi.fn(),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(placementAttempt),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({ milestoneTests: [] }),
      }),
    } as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);
    vi.spyOn(PlacementResultModel, "updateOne").mockResolvedValueOnce({} as never);
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ visibleToStudent: false }),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ showScoreAfterSubmit: true }),
      }),
    } as never);
    vi.spyOn(attemptRisk, "refreshAttemptRiskScore").mockResolvedValueOnce(false);
    mockEmptyPendingQueue();
    const notifSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValueOnce({} as never);

    await gradeWriting(
      { attemptId: attemptId.toString(), task1: { score: 7.5 } },
      teacherId,
      "teacher"
    );

    await vi.waitFor(() => {
      expect(notifSpy).toHaveBeenCalledTimes(1);
    });
    const payload = notifSpy.mock.calls[0]?.[0] as unknown as {
      body: string;
      metadata: Record<string, unknown>;
    };
    expect(payload.body).not.toMatch(/\d/);
    expect(payload.metadata).not.toHaveProperty("overallWritingScore");
  });

  it("falls back safely without hanging when PlacementInvitationModel.findOne mockResolvedValueOnce is exhausted", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    const placementAttempt = {
      _id: attemptId,
      studentId,
      status: "submitted",
      examKind: "mock",
      examPurpose: "placement",
      examId: { createdBy: new mongoose.Types.ObjectId(teacherId), kind: "mock", purpose: "placement" },
      assignmentId: null,
      scores: {},
      save: vi.fn(),
    };

    // Exhaust mockResolvedValueOnce before calling gradeWriting (simulating finalizeAttempt -> gradeWriting in same test)
    const invSpy = vi
      .spyOn(PlacementInvitationModel, "findOne")
      .mockResolvedValueOnce({ showScoreAfterSubmit: true } as never);
    await PlacementInvitationModel.findOne({ attemptId });
    expect(invSpy).toHaveBeenCalledTimes(1);

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(placementAttempt),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({ milestoneTests: [] }),
      }),
    } as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);
    vi.spyOn(PlacementResultModel, "updateOne").mockResolvedValueOnce({} as never);
    vi.spyOn(attemptRisk, "refreshAttemptRiskScore").mockResolvedValueOnce(false);
    mockEmptyPendingQueue();
    const notifSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValueOnce({} as never);

    const res = await gradeWriting(
      { attemptId: attemptId.toString(), task1: { score: 7.0 } },
      teacherId,
      "teacher"
    );
    expect(res.overallWritingScore).toBe(7.0);
    await vi.waitFor(() => {
      expect(notifSpy).toHaveBeenCalledTimes(1);
    });
  });
});

