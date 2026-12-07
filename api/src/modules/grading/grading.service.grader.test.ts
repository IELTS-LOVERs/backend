import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../common/errors/AppError.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { GradingClaimModel } from "./grading-claim.model.js";
import {
  getAttemptForGrading,
  getPendingWritingSubmissions,
  gradeWriting,
} from "./grading.service.js";
import { WritingReviewModel } from "./writing-review.model.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("grading.service (grader mode)", () => {
  const graderId = new mongoose.Types.ObjectId().toString();
  const adminId = new mongoose.Types.ObjectId();
  const inScopeClassId = new mongoose.Types.ObjectId();
  const outScopeClassId = new mongoose.Types.ObjectId();
  const inScopeStudentId = new mongoose.Types.ObjectId();
  const outScopeStudentId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("returns empty queue immediately when grader has canGradeWriting=false", async () => {
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [inScopeStudentId],
      classIds: [inScopeClassId],
      canGradeWriting: false,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });

    const examFindSpy = vi.spyOn(ExamModel, "find");
    const result = await getPendingWritingSubmissions(graderId, "teacher", {}, "grader");

    expect(result).toEqual({ items: [], totalPending: 0 });
    expect(examFindSpy).not.toHaveBeenCalled();
  });

  it("scopes pending writing queue by studentIds (including admin-authored practice attempts) and rejects out-of-scope classId", async () => {
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      studentIds: [inScopeStudentId],
      classIds: [inScopeClassId],
      canGradeWriting: true,
      canGradeSpeaking: false,
      canGradePaidRequests: false,
    });

    // Out-of-scope classId -> 403 FORBIDDEN
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: outScopeClassId,
          teacherId: adminId,
          students: [outScopeStudentId],
        }),
      }),
    } as never);
    await expect(
      getPendingWritingSubmissions(
        graderId,
        "teacher",
        { classId: outScopeClassId.toString() },
        "grader"
      )
    ).rejects.toThrow(ForbiddenError);

    // In-scope classId + general grader queue -> uses studentId: { $in: scope.studentIds }
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: inScopeClassId,
          teacherId: adminId,
          students: [inScopeStudentId],
        }),
      }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: examId, title: "Admin Practice Writing", createdBy: adminId },
        ]),
      }),
    } as never);

    let capturedPipeline: Array<Record<string, unknown>> = [];
    const attemptId = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce(((pipeline: unknown) => {
      capturedPipeline = pipeline as Array<Record<string, unknown>>;
      return Promise.resolve([
        {
          metadata: [{ totalPending: 1 }],
          items: [
            {
              _id: attemptId,
              examId,
              submittedAt: new Date("2026-10-01"),
              suspicious: false,
              student: { fullName: "In Scope Student", email: "s@test.com" },
            },
          ],
        },
      ]);
    }) as never);
    vi.spyOn(GradingClaimModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);

    const res = await getPendingWritingSubmissions(
      graderId,
      "teacher",
      { classId: inScopeClassId.toString() },
      "grader"
    );

    expect(res.totalPending).toBe(1);
    expect(res.items[0].examTitle).toBe("Admin Practice Writing");
    const match = capturedPipeline[0].$match as { $and: Array<Record<string, unknown>> };
    expect(match.$and).toEqual(
      expect.arrayContaining([{ studentId: { $in: [inScopeStudentId] } }])
    );
  });

  it("allows grader to open and grade an admin-authored attempt in scope and shows class + prior reviews regardless of teacherId", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const priorAttemptId = new mongoose.Types.ObjectId();

    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      studentIds: [inScopeStudentId],
      classIds: [inScopeClassId],
      canGradeWriting: true,
      canGradeSpeaking: false,
      canGradePaidRequests: false,
    });

    const mockAttempt = {
      _id: attemptId,
      status: "submitted",
      examKind: "practice",
      scoringMode: "raw",
      studentId: { _id: inScopeStudentId, fullName: "Student A" },
      examId: { _id: examId, title: "Admin Writing", createdBy: adminId, kind: "practice", scoringMode: "raw" },
      assignmentId: null,
      skills: ["writing"],
      answers: [],
      scores: {},
      save: vi.fn().mockResolvedValue(undefined),
      resultDetails: [
        {
          questionId: new mongoose.Types.ObjectId(),
          groupType: "writing_task_1",
          skill: "writing",
          studentAnswer: "Essay body",
          prompt: "Prompt",
          promptDoc: null,
          mediaIds: [],
        },
      ],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    let capturedClassQuery: Record<string, unknown> | undefined;
    vi.spyOn(ClassModel, "findOne").mockImplementationOnce(((query: Record<string, unknown>) => {
      capturedClassQuery = query;
      return {
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue({ name: "IELTS 6.5 Evening" }),
        }),
      };
    }) as never);

    let capturedReviewQuery: Record<string, unknown> | undefined;
    vi.spyOn(WritingReviewModel, "find").mockImplementationOnce(((query: Record<string, unknown>) => {
      capturedReviewQuery = query;
      return {
        sort: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValue([
          {
            attemptId: { _id: priorAttemptId, submittedAt: new Date("2026-09-01"), examId: { title: "Prev" } },
            overallWritingScore: 6.0,
          },
        ]),
      };
    }) as never);

    const view = await getAttemptForGrading(attemptId.toString(), graderId, "teacher", "grader");
    expect(view.studentContext?.className).toBe("IELTS 6.5 Evening");
    expect(view.studentContext?.last3WritingReviews).toHaveLength(1);
    // Grader queries WritingReviewModel without restricting to teacherId, and filters ClassModel by scope.classIds
    expect(capturedReviewQuery).not.toHaveProperty("teacherId");
    expect(capturedClassQuery).toMatchObject({ _id: { $in: [inScopeClassId] } });

    // Now test gradeWriting for grader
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
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);

    const gradeRes = await gradeWriting(
      { attemptId: attemptId.toString(), task1: { score: 6.5 } },
      graderId,
      "teacher",
      "grader"
    );
    expect(gradeRes.overallWritingScore).toBe(6.5);
  });

  it("denies grader opening or grading an attempt outside their student/class scope", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      studentIds: [inScopeStudentId],
      classIds: [inScopeClassId],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });

    const outScopeAttempt = {
      _id: attemptId,
      status: "submitted",
      studentId: { _id: outScopeStudentId, fullName: "Outside" },
      examId: { _id: examId, createdBy: adminId },
      assignmentId: null,
      skills: ["writing"],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(outScopeAttempt),
    } as never);
    await expect(
      getAttemptForGrading(attemptId.toString(), graderId, "teacher", "grader")
    ).rejects.toThrow(ForbiddenError);

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(outScopeAttempt),
    } as never);
    await expect(
      gradeWriting(
        { attemptId: attemptId.toString(), task1: { score: 6.5 } },
        graderId,
        "teacher",
        "grader"
      )
    ).rejects.toThrow(ForbiddenError);
  });
});
