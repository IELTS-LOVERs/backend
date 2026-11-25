import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { ExamEventModel } from "../anti-cheat/exam-event.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { ExamModel } from "./exam.model.js";
import {
  clone,
  close,
  convertToDraft,
  publish,
  remove,
  reopen,
  unpublish,
} from "./exam-lifecycle.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("publish, unpublish, and close", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("throws BadRequestError (EXAM_EMPTY) when publishing exam with no sections", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      sections: [],
      status: "draft",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(publish(examId.toString(), teacherId.toString(), "teacher")).rejects.toThrow(
      BadRequestError
    );
  });

  it("throws BadRequestError (EXAM_EMPTY) when sections have 0 questions", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      sections: [{ questionGroups: [] }],
      status: "draft",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(publish(examId.toString(), teacherId.toString(), "teacher")).rejects.toThrow(
      BadRequestError
    );
  });

  it("publishes successfully when sections have at least one question", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      sections: [
        {
          skill: "listening",
          questionGroups: [
            {
              groupType: "short_answer",
              questions: [
                { questionNumber: 1, prompt: "Q1", acceptedAnswers: ["answer"], points: 40 },
              ],
            },
          ],
        },
      ],
      status: "draft",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const result = await publish(examId.toString(), teacherId.toString(), "teacher");
    expect(result.status).toBe("published");
    expect(mockExam.status).toBe("published");
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("throws BadRequestError (EXAM_EMPTY) when practice has 0 sections", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      sections: [],
      status: "draft",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(publish(examId.toString(), teacherId.toString(), "teacher")).rejects.toThrow(
      "Đề thi phải có ít nhất một câu hỏi để xuất bản."
    );
  });

  it("allows practice exam with multiple sections (multi-part)", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      scoringMode: "raw",
      sections: [
        { skill: "reading", part: 1, questionGroups: [{ questions: [{ questionNumber: 1, acceptedAnswers: ["a"] }] }] },
        { skill: "reading", part: 2, questionGroups: [{ questions: [{ questionNumber: 2, acceptedAnswers: ["b"] }] }] },
      ],
      status: "draft",
      save: vi.fn().mockResolvedValue(true),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const result = await publish(examId.toString(), teacherId.toString(), "teacher");
    expect(result.status).toBe("published");
  });

  it("publishes a writing practice without an answer key", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      sections: [
        {
          skill: "writing",
          part: 2,
          title: "Writing Task 2",
          questionGroups: [
            {
              groupType: "writing_task_2",
              config: {},
              questions: [{ questionNumber: 1, prompt: "Essay", acceptedAnswers: [], points: 1 }],
            },
          ],
        },
      ],
      status: "draft",
      save: vi.fn().mockResolvedValue(true),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const result = await publish(examId.toString(), teacherId.toString(), "teacher");

    expect(result.status).toBe("published");
    expect(mockExam.scoringMode).toBe("raw");
  });

  it("publishes a mixed practice containing Listening, Reading and Writing", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      sections: [
        { skill: "listening", part: 1, questionGroups: [{ questions: [{ questionNumber: 1, acceptedAnswers: ["a"] }] }] },
        { skill: "reading", part: 1, questionGroups: [{ questions: [{ questionNumber: 1, acceptedAnswers: ["b"] }] }] },
        { skill: "writing", part: 1, questionGroups: [{ groupType: "writing_task_1", questions: [{ questionNumber: 1, acceptedAnswers: [] }] }] },
      ],
      status: "draft",
      save: vi.fn().mockResolvedValue(true),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const result = await publish(examId.toString(), teacherId.toString(), "teacher");
    expect(result.status).toBe("published");
  });

  it("forces practice scoringMode to raw on publish (legacy band data)", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      scoringMode: "band",
      bandConversion: { mode: "auto", readingType: "academic" },
      sections: [
        { skill: "reading", questionGroups: [{ questions: [{ questionNumber: 1, points: 13, acceptedAnswers: ["a"] }] }] },
      ],
      status: "draft",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(publish(examId.toString(), teacherId.toString(), "teacher")).resolves.toMatchObject({
      status: "published",
    });
    expect(mockExam.scoringMode).toBe("raw");
    expect(mockExam.bandConversion).toBeUndefined();
  });

  it("throws BadRequestError (CURRICULUM_PART_MISMATCH) when curriculum.part != section.part", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      curriculum: { part: 2 },
      sections: [
        { part: 1, skill: "reading", questionGroups: [{ questions: [{ questionNumber: 1, acceptedAnswers: ["a"] }] }] },
      ],
      status: "draft",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(publish(examId.toString(), teacherId.toString(), "teacher")).rejects.toThrow(
      "Phần curriculum.part (2) phải khớp với phần thi (1)."
    );
  });

  it("rejects publishing a multi-section exam with an empty questionGroups section (BE-MED-02)", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "draft",
      kind: "mock",
      durationMinutes: 60,
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "Part 1",
          questionGroups: [
            {
              groupType: "short_answer",
              config: {},
              questions: [{ questionNumber: 1, acceptedAnswers: ["a"], points: 1 }],
            },
          ],
        },
        {
          skill: "reading",
          part: 1,
          title: "Passage 1",
          questionGroups: [],
        },
      ],
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      publish(examId.toString(), teacherId.toString(), "teacher")
    ).rejects.toMatchObject({ errorCode: "EXAM_SECTION_EMPTY" });
  });

  it("throws BadRequestError (EXAM_NOT_PUBLISHED) when unpublishing non-published exam", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "draft",
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(unpublish(examId.toString(), teacherId.toString(), "teacher")).rejects.toThrow(
      BadRequestError
    );
  });

  it("throws BadRequestError (EXAM_HAS_ATTEMPTS) when unpublishing exam with student attempts", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "published",
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(2 as never);

    await expect(unpublish(examId.toString(), teacherId.toString(), "teacher")).rejects.toThrow(
      BadRequestError
    );
  });

  it("unpublishes successfully when published and has 0 attempts", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "published",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);

    const result = await unpublish(examId.toString(), teacherId.toString(), "teacher");
    expect(result.status).toBe("draft");
    expect(mockExam.status).toBe("draft");
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("closes an owned exam", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "published",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const result = await close(examId.toString(), teacherId.toString(), "teacher");
    expect(result).toEqual({ id: examId.toString(), status: "closed" });
    expect(mockExam.status).toBe("closed");
    expect(mockExam.save).toHaveBeenCalled();
  });
});

describe("BUG-04 clone ownership and deep copy", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("denies cloning an exam owned by another teacher", async () => {
    const original = {
      _id: new mongoose.Types.ObjectId(),
      createdBy: new mongoose.Types.ObjectId(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(original as never);

    await expect(
      clone(original._id.toString(), "stranger-teacher", "teacher")
    ).rejects.toThrow(ForbiddenError);
  });

  it("copies kind, scoringMode, curriculum, and postSubmissionResources when cloning", async () => {
    const original = {
      _id: new mongoose.Types.ObjectId(),
      title: "Test Exam",
      description: "Description",
      kind: "practice",
      scoringMode: "raw",
      curriculum: { collectionName: "Cam 18", testNumber: 1, part: 1, orderIndex: 1 },
      postSubmissionResources: { solutionVideoUrl: "https://youtube.com/watch?v=123" },
      durationMinutes: 20,
      sections: [],
      openAt: undefined,
      closeAt: undefined,
      createdBy: teacherId,
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(original as never);

    let createArgs: unknown;
    vi.spyOn(ExamModel, "create").mockImplementationOnce((args: unknown) => {
      createArgs = args;
      return {
        _id: new mongoose.Types.ObjectId(),
        title: (args as { title: string }).title,
        status: "draft",
      } as never;
    });

    const result = await clone(original._id.toString(), teacherId.toString(), "teacher");
    expect(result.status).toBe("draft");
    expect(result.title).toBe("[Bản sao] Test Exam");
    expect(createArgs).toMatchObject({
      kind: "practice",
      scoringMode: "raw",
      curriculum: original.curriculum,
      postSubmissionResources: original.postSubmissionResources,
    });
  });

  it("copies bannerUrl and strips _id from questionGroups, questions, and vocabularyItems", async () => {
    const oldGroupId = new mongoose.Types.ObjectId();
    const oldQuestionId = new mongoose.Types.ObjectId();
    const oldVocabId = new mongoose.Types.ObjectId();

    const original = {
      _id: examId,
      title: "Original",
      bannerUrl: "https://example.com/banner.png",
      kind: "mock",
      scoringMode: "band",
      durationMinutes: 60,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          title: "Passage 1",
          mediaIds: [],
          questionGroups: [
            {
              _id: oldGroupId,
              groupType: "short_answer",
              instructions: "Answer",
              config: {},
              questions: [
                {
                  _id: oldQuestionId,
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["yes"],
                  points: 1,
                  mediaIds: [],
                },
              ],
            },
          ],
        },
      ],
      postSubmissionResources: {
        vocabularyItems: [
          { _id: oldVocabId, word: "lucid", meaning: "rõ ràng" },
        ],
      },
      createdBy: teacherId,
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(original as never);

    let createdPayload: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "create").mockImplementationOnce((payload: unknown) => {
      createdPayload = payload as Record<string, unknown>;
      return {
        _id: new mongoose.Types.ObjectId(),
        title: (payload as { title: string }).title,
        status: "draft",
      } as never;
    });

    await clone(examId.toString(), teacherId.toString(), "teacher");

    expect(createdPayload?.bannerUrl).toBe("https://example.com/banner.png");
    const sections = createdPayload?.sections as Array<{
      questionGroups: Array<{ _id?: unknown; questions: Array<{ _id?: unknown }> }>;
    }>;
    expect(sections[0].questionGroups[0]._id).toBeUndefined();
    expect(sections[0].questionGroups[0].questions[0]._id).toBeUndefined();
    const resources = createdPayload?.postSubmissionResources as {
      vocabularyItems: Array<{ _id?: unknown; word: string }>;
    };
    expect(resources.vocabularyItems[0]._id).toBeUndefined();
    expect(resources.vocabularyItems[0].word).toBe("lucid");
  });
});

describe("exam lifecycle: delete / reopen / convert to draft", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  function buildPublishableExam(overrides: Record<string, unknown> = {}) {
    return {
      _id: examId,
      createdBy: teacherId,
      durationMinutes: 60,
      sections: [
        {
          skill: "listening",
          questionGroups: [
            {
              groupType: "short_answer",
              questions: [
                {
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["answer"],
                  points: 40,
                },
              ],
            },
          ],
        },
      ],
      save: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it("deletes a draft exam without attempts or assignments", async () => {
    const mockExam = { _id: examId, createdBy: teacherId, status: "draft" };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);
    const assignmentDelete = vi
      .spyOn(AssignmentModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 0 } as never);
    const deleteSpy = vi
      .spyOn(ExamModel, "deleteOne")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);

    const result = await remove(examId.toString(), teacherId.toString(), "teacher");

    expect(assignmentDelete).toHaveBeenCalledWith({ examId });
    expect(deleteSpy).toHaveBeenCalledWith({ _id: examId });
    expect(result).toEqual({
      id: examId.toString(),
      deletedAssignments: 0,
      deletedAttempts: 0,
      deletedActiveAttempts: 0,
      forced: false,
    });
  });

  it("deletes a closed exam assigned to a class and cascades its assignments", async () => {
    const mockExam = { _id: examId, createdBy: teacherId, status: "closed" };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);
    const assignmentDelete = vi
      .spyOn(AssignmentModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 2 } as never);
    const deleteSpy = vi
      .spyOn(ExamModel, "deleteOne")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);

    const result = await remove(examId.toString(), teacherId.toString(), "teacher");

    expect(assignmentDelete).toHaveBeenCalledWith({ examId });
    expect(deleteSpy).toHaveBeenCalledWith({ _id: examId });
    expect(result.deletedAssignments).toBe(2);
    expect(result.deletedAttempts).toBe(0);
  });

  it("blocks deleting a published exam", async () => {
    const mockExam = { _id: examId, createdBy: teacherId, status: "published" };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      remove(examId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow("Đề đã xuất bản không thể xoá trực tiếp");
  });

  it("blocks deleting an exam with student attempts", async () => {
    const mockExam = { _id: examId, createdBy: teacherId, status: "closed" };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({ _id: examId } as never);

    await expect(
      remove(examId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow("Không thể xoá đề đã có học sinh làm bài.");
  });

  it("blocks a teacher from force deleting", async () => {
    const mockExam = { _id: examId, createdBy: teacherId, status: "closed" };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      remove(examId.toString(), teacherId.toString(), "teacher", { force: true })
    ).rejects.toThrow("Chỉ quản trị viên mới có thể xoá cứng đề thi.");
  });

  it("force deletes an exam while an attempt is still in progress as admin", async () => {
    const adminId = new mongoose.Types.ObjectId();
    const attemptIds = [new mongoose.Types.ObjectId()];
    const mockExam = { _id: examId, createdBy: teacherId, status: "published" };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(AttemptModel, "distinct").mockResolvedValueOnce(attemptIds as never);
    vi.spyOn(WritingReviewModel, "deleteMany").mockResolvedValueOnce({
      deletedCount: 0,
    } as never);
    vi.spyOn(ExamEventModel, "deleteMany").mockResolvedValueOnce({
      deletedCount: 0,
    } as never);
    vi.spyOn(AttemptModel, "deleteMany").mockResolvedValueOnce({
      deletedCount: 1,
    } as never);
    vi.spyOn(AssignmentModel, "deleteMany").mockResolvedValueOnce({
      deletedCount: 0,
    } as never);
    vi.spyOn(ExamModel, "deleteOne").mockResolvedValueOnce({
      deletedCount: 1,
    } as never);

    const result = await remove(examId.toString(), adminId.toString(), "admin", {
      force: true,
    });

    expect(result.deletedAttempts).toBe(1);
    expect(result.deletedActiveAttempts).toBe(1);
    expect(result.forced).toBe(true);
  });

  it("force deletes a published exam with attempts as admin", async () => {
    const adminId = new mongoose.Types.ObjectId();
    const attemptIds = [
      new mongoose.Types.ObjectId(),
      new mongoose.Types.ObjectId(),
    ];
    const mockExam = { _id: examId, createdBy: teacherId, status: "published" };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "distinct").mockResolvedValueOnce(attemptIds as never);
    const reviewDelete = vi
      .spyOn(WritingReviewModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);
    const eventDelete = vi
      .spyOn(ExamEventModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 5 } as never);
    const attemptDelete = vi
      .spyOn(AttemptModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 2 } as never);
    const assignmentDelete = vi
      .spyOn(AssignmentModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);
    const examDelete = vi
      .spyOn(ExamModel, "deleteOne")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);

    const result = await remove(examId.toString(), adminId.toString(), "admin", {
      force: true,
    });

    expect(reviewDelete).toHaveBeenCalledWith({
      attemptId: { $in: attemptIds },
    });
    expect(eventDelete).toHaveBeenCalledWith({
      attemptId: { $in: attemptIds },
    });
    expect(attemptDelete).toHaveBeenCalledWith({ examId });
    expect(assignmentDelete).toHaveBeenCalledWith({ examId });
    expect(examDelete).toHaveBeenCalledWith({ _id: examId });
    expect(result).toEqual({
      id: examId.toString(),
      deletedAssignments: 1,
      deletedAttempts: 2,
      deletedActiveAttempts: 0,
      forced: true,
    });
  });

  it("force deletes a practice exam with attempts as admin", async () => {
    const adminId = new mongoose.Types.ObjectId();
    const attemptIds = [new mongoose.Types.ObjectId()];
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "closed",
      kind: "practice",
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(AttemptModel, "distinct").mockResolvedValueOnce(attemptIds as never);
    vi.spyOn(WritingReviewModel, "deleteMany").mockResolvedValueOnce({
      deletedCount: 0,
    } as never);
    vi.spyOn(ExamEventModel, "deleteMany").mockResolvedValueOnce({
      deletedCount: 0,
    } as never);
    const attemptDelete = vi
      .spyOn(AttemptModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);
    vi.spyOn(AssignmentModel, "deleteMany").mockResolvedValueOnce({
      deletedCount: 0,
    } as never);
    vi.spyOn(ExamModel, "deleteOne").mockResolvedValueOnce({
      deletedCount: 1,
    } as never);

    const result = await remove(examId.toString(), adminId.toString(), "admin", {
      force: true,
    });

    expect(attemptDelete).toHaveBeenCalledWith({ examId });
    expect(result.deletedAttempts).toBe(1);
    expect(result.forced).toBe(true);
  });

  it("reopens a closed exam as published", async () => {
    const mockExam = buildPublishableExam({ status: "closed" });
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce(mockExam as never)
      .mockResolvedValueOnce(mockExam as never);

    const result = await reopen(examId.toString(), teacherId.toString(), "teacher");

    expect(result.status).toBe("published");
    expect(result.clearedCloseAt).toBeUndefined();
    expect(mockExam.status).toBe("published");
  });

  it("clears a past closeAt when reopening and rolls back closeAt if publish validation fails", async () => {
    const pastCloseAt = new Date(Date.now() - 60_000);
    const mockExam = buildPublishableExam({
      status: "closed",
      closeAt: pastCloseAt,
    });
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce(mockExam as never)
      .mockResolvedValueOnce(mockExam as never);

    const result = await reopen(examId.toString(), teacherId.toString(), "teacher");

    expect(result.status).toBe("published");
    expect(result.clearedCloseAt).toBe(true);
    expect(mockExam.closeAt).toBeUndefined();

    // Rollback test: publish fails due to empty sections
    const unpublishableExam = buildPublishableExam({
      status: "closed",
      closeAt: pastCloseAt,
      sections: [],
    });
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce(unpublishableExam as never)
      .mockResolvedValueOnce(unpublishableExam as never);

    await expect(
      reopen(examId.toString(), teacherId.toString(), "teacher")
    ).rejects.toMatchObject({ errorCode: "EXAM_EMPTY" });
    expect(unpublishableExam.closeAt).toBe(pastCloseAt);
    expect(unpublishableExam.save).toHaveBeenCalledTimes(2);
  });

  it("refuses to reopen an exam that is not closed", async () => {
    const mockExam = buildPublishableExam({ status: "published" });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      reopen(examId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow("Chỉ có thể mở lại đề thi đang ở trạng thái đã đóng.");
  });

  it("converts a published exam to draft when it has no attempts", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "published",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    const result = await convertToDraft(examId.toString(), teacherId.toString(), "teacher");

    expect(result).toEqual({ id: examId.toString(), status: "draft" });
    expect(mockExam.status).toBe("draft");
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("blocks converting an exam that already has attempts", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "published",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({ _id: examId } as never);

    await expect(
      convertToDraft(examId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow("Đề đã có học sinh làm bài. Hãy nhân bản đề để chỉnh sửa.");
    expect(mockExam.save).not.toHaveBeenCalled();
  });

  it("treats converting a draft exam as a no-op", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "draft",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const result = await convertToDraft(examId.toString(), teacherId.toString(), "teacher");

    expect(result).toEqual({ id: examId.toString(), status: "draft" });
    expect(mockExam.save).not.toHaveBeenCalled();
  });

  it("clears a past closeAt when converting a closed exam to draft", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "closed",
      closeAt: new Date(Date.now() - 60_000),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    const result = await convertToDraft(examId.toString(), teacherId.toString(), "teacher");

    expect(result).toEqual({
      id: examId.toString(),
      status: "draft",
      clearedCloseAt: true,
    });
    expect(mockExam.closeAt).toBeUndefined();
    expect(mockExam.status).toBe("draft");
  });

  it("keeps a future closeAt when converting a published exam to draft", async () => {
    const future = new Date(Date.now() + 3_600_000);
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      status: "published",
      closeAt: future,
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    const result = await convertToDraft(examId.toString(), teacherId.toString(), "teacher");

    expect(result).toEqual({ id: examId.toString(), status: "draft" });
    expect(mockExam.closeAt).toBe(future);
  });
});
