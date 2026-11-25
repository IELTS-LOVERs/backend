import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../common/errors/AppError.js";
import * as minioConfig from "../../config/minio.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { MediaModel } from "../media/media.model.js";
import { WritingReviewModel } from "./writing-review.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import {
  assertTeacherOwnsAttempt,
  canTeacherGradeAttempt,
  countWords,
  getAttemptForGrading,
  getPendingWritingSubmissions,
  gradeWriting,
} from "./grading.service.js";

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
});

describe("getAttemptForGrading (promptDoc & media contract)", () => {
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

    const view = await getAttemptForGrading(attemptId.toString(), teacherId, "teacher");
    expect(findExamSpy).toHaveBeenCalledTimes(1);
    expect(view.writingTasks[0].media.map((m) => m.id)).toEqual([chartId.toString()]);
  });
});

describe("getPendingWritingSubmissions", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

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
});

