import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { ExamEventModel } from "../anti-cheat/exam-event.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { MediaModel } from "../media/media.model.js";
import * as minioConfig from "../../config/minio.js";
import { ExamModel } from "./exam.model.js";
import { canStudentAccessExam } from "./exam.access.js";
import {
  assertOwnership,
  buildCollectionFilter,
  clone,
  compareExamTitles,
  convertToDraft,
  getById,
  list,
  mapSections,
  publish,
  remove,
  reopen,
  unpublish,
  update,
  updateMetadata,
} from "./exam.service.js";

describe("mapSections", () => {
  it("converts hex strings to ObjectIds for mediaIds and group ids", () => {
    const groupId = new mongoose.Types.ObjectId().toString();
    const m1 = new mongoose.Types.ObjectId().toString();

    const sections = mapSections([
      {
        skill: "listening",
        part: 1,
        title: "Section 1",
        instructions: "Listen carefully",
        passageText: undefined,
        mediaIds: [m1],
        questionGroups: [
          {
            _id: groupId,
            groupType: "form_completion",
            instructions: "Complete the notes.",
            config: { maxWords: 1 },
            questions: [
              {
                questionNumber: 1,
                prompt: "City: [1]",
                acceptedAnswers: ["london"],
                points: 1,
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ]);

    expect(sections).toHaveLength(1);
    expect(sections[0].skill).toBe("listening");
    expect(sections[0].part).toBe(1);
    expect(sections[0].mediaIds?.[0].toString()).toBe(m1);
    expect(sections[0].questionGroups).toHaveLength(1);
    expect(sections[0].questionGroups[0].groupType).toBe("form_completion");
    expect(sections[0].questionGroups[0]._id?.toString()).toBe(groupId);
  });
});

describe("assertOwnership", () => {
  const creatorId = new mongoose.Types.ObjectId();

  it("permits admin role to manage any exam", () => {
    const exam = { createdBy: creatorId };
    expect(() => assertOwnership(exam, "admin-user", "admin")).not.toThrow();
  });

  it("permits the creator teacher to manage their exam", () => {
    const exam = { createdBy: creatorId };
    expect(() => assertOwnership(exam, creatorId.toString(), "teacher")).not.toThrow();
  });

  it("throws ForbiddenError for a non-owner teacher", () => {
    const exam = { createdBy: creatorId };
    expect(() => assertOwnership(exam, "stranger-teacher", "teacher")).toThrow(ForbiddenError);
  });
});

describe("publish and unpublish", () => {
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
});

describe("student access to exams", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("forces status 'published' and only assigned exam ids when role is student in list", async () => {
    const classId = new mongoose.Types.ObjectId();
    const assignedExamId = new mongoose.Types.ObjectId();

    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([{ _id: classId }]),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([{ examId: assignedExamId }]),
    } as never);

    let capturedQuery: unknown;
    vi.spyOn(ExamModel, "find").mockImplementationOnce((query: unknown) => {
      capturedQuery = query;
      return {
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as never;
    });
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);
    const distinctSpy = vi.spyOn(AttemptModel, "distinct");

    await list(studentId, "student", { page: 1, limit: 10 });
    expect(capturedQuery).toEqual({
      status: "published",
      _id: { $in: [assignedExamId] },
    });
    expect(distinctSpy).not.toHaveBeenCalled();
  });

  it("throws ForbiddenError when student tries to get non-published exam", async () => {
    const draftExam = {
      _id: new mongoose.Types.ObjectId(),
      status: "draft",
      sections: [],
    };
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(draftExam),
    } as never);

    await expect(getById("exam-123", studentId, "student")).rejects.toThrow(ForbiddenError);
  });
});

describe("exam list deletion flags", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  it("marks attempts and assignments for teacher list rows", async () => {
    const examA = new mongoose.Types.ObjectId();
    const examB = new mongoose.Types.ObjectId();
    const exams = [
      {
        _id: examA,
        title: "Exam A",
        durationMinutes: 60,
        status: "draft",
        kind: "mock",
        sections: [],
        createdAt: new Date(),
      },
      {
        _id: examB,
        title: "Exam B",
        durationMinutes: 60,
        status: "closed",
        kind: "practice",
        sections: [],
        createdAt: new Date(),
      },
    ];

    vi.spyOn(ExamModel, "find").mockImplementationOnce(
      () =>
        ({
          sort: vi.fn().mockReturnValue({
            skip: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(exams),
            }),
          }),
        }) as never
    );
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(2 as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      { _id: examA, total: 1, active: 0 },
    ] as never);
    vi.spyOn(AssignmentModel, "distinct").mockResolvedValueOnce([examB] as never);

    const result = await list(teacherId, "teacher", { page: 1, limit: 10 });

    expect(result.exams[0]).toMatchObject({
      id: examA.toString(),
      hasAttempts: true,
      hasAssignments: false,
      attemptsCount: 1,
      activeAttemptsCount: 0,
    });
    expect(result.exams[1]).toMatchObject({
      id: examB.toString(),
      hasAttempts: false,
      hasAssignments: true,
      attemptsCount: 0,
      activeAttemptsCount: 0,
    });
    expect(result.exams[0].skills).toEqual([]);
  });

  it("reports distinct skills in IELTS order", async () => {
    const exam = {
      _id: new mongoose.Types.ObjectId(),
      title: "Practice combo",
      durationMinutes: 40,
      status: "published",
      kind: "practice",
      sections: [
        { skill: "writing", part: 1 },
        { skill: "reading", part: 1 },
        { skill: "reading", part: 2 },
        { skill: "listening", part: 1 },
      ],
      createdAt: new Date(),
    };

    vi.spyOn(ExamModel, "find").mockImplementationOnce(
      () =>
        ({
          sort: vi.fn().mockReturnValue({
            skip: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([exam]),
            }),
          }),
        }) as never
    );
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([] as never);
    vi.spyOn(AssignmentModel, "distinct").mockResolvedValueOnce([] as never);

    const result = await list(teacherId, "teacher", { page: 1, limit: 10 });

    expect(result.exams[0].skills).toEqual(["listening", "reading", "writing"]);
    expect(result.exams[0].sectionsCount).toBe(4);
  });
});

describe("exam list filters and sorting", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  function mockExamPage(
    exams: unknown[],
    onQuery?: (query: unknown) => void
  ) {
    const sortSpy = vi.fn().mockImplementation(() => ({
      skip: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(exams),
      }),
    }));
    const collationSpy = vi.fn();
    const chain = { collation: collationSpy, sort: sortSpy };
    collationSpy.mockReturnValue(chain);
    vi.spyOn(ExamModel, "find").mockImplementationOnce((query: unknown) => {
      onQuery?.(query);
      return chain as never;
    });
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(
      exams.length as never
    );
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([] as never);
    vi.spyOn(AssignmentModel, "distinct").mockResolvedValueOnce([] as never);
    return { sortSpy, collationSpy };
  }

  function examRow(title: string) {
    return {
      _id: new mongoose.Types.ObjectId(),
      title,
      durationMinutes: 20,
      status: "published",
      kind: "practice",
      sections: [],
      createdAt: new Date(),
    };
  }

  it("filters by skill and search and keeps the default date sort", async () => {
    let capturedQuery: unknown;
    const { sortSpy } = mockExamPage([], (query) => {
      capturedQuery = query;
    });

    await list(teacherId, "teacher", {
      skill: "reading",
      search: "cam 8",
      page: 1,
      limit: 10,
    });

    expect(capturedQuery).toMatchObject({ "sections.skill": "reading" });
    const and = (capturedQuery as { $and?: Array<Record<string, unknown>> }).$and;
    expect(and).toHaveLength(1);
    expect(and?.[0]).toHaveProperty("$or");
    expect(sortSpy).toHaveBeenCalledWith({ createdAt: -1 });
  });

  it("uses the requested title sort and natural-sorts the returned page", async () => {
    const exams = [examRow("CAM 10 - Test 1"), examRow("CAM 8 - Test 1"), examRow("CAM 9 - Test 1")];
    const { sortSpy, collationSpy } = mockExamPage(exams);

    const result = await list(teacherId, "teacher", {
      sort: "title_asc",
      page: 1,
      limit: 10,
    });

    expect(collationSpy).toHaveBeenCalledWith({
      locale: "en",
      numericOrdering: true,
    });
    expect(sortSpy).toHaveBeenCalledWith({ title: 1, createdAt: -1 });
    expect(result.exams.map((exam) => exam.title)).toEqual([
      "CAM 8 - Test 1",
      "CAM 9 - Test 1",
      "CAM 10 - Test 1",
    ]);
  });

  it("uses the collection sort spec when requested", async () => {
    const { sortSpy, collationSpy } = mockExamPage([]);

    await list(teacherId, "teacher", {
      sort: "collection_asc",
      page: 1,
      limit: 10,
    });

    expect(collationSpy).toHaveBeenCalledWith({
      locale: "en",
      numericOrdering: true,
    });
    expect(sortSpy).toHaveBeenCalledWith({
      "curriculum.collectionName": 1,
      "curriculum.testNumber": 1,
      "curriculum.part": 1,
      title: 1,
    });
  });

  it("compares titles naturally so CAM 8 < CAM 9 < CAM 10", () => {
    expect(compareExamTitles("CAM 8", "CAM 9")).toBeLessThan(0);
    expect(compareExamTitles("CAM 9", "CAM 10")).toBeLessThan(0);
    expect(compareExamTitles("CAM 10", "CAM 8")).toBeGreaterThan(0);
  });

  it("builds alias filters for Cambridge, Vol, Road to IELTS and custom groups", () => {
    const read = (filter: Record<string, unknown>) => {
      const or = filter.$or as Array<Record<string, RegExp>>;
      return or[0]["curriculum.collectionName"];
    };

    expect(read(buildCollectionFilter("Cambridge")).test("Cam 8")).toBe(true);
    expect(read(buildCollectionFilter("Cambridge")).test("Cam")).toBe(true);
    expect(read(buildCollectionFilter("Cambridge")).test("Cambridge IELTS 18")).toBe(true);
    expect(read(buildCollectionFilter("Cambridge")).test("Actual Test 1")).toBe(false);
    expect(read(buildCollectionFilter("Vol")).test("Vol 2")).toBe(true);
    expect(read(buildCollectionFilter("Vol")).test("Volume 1")).toBe(true);
    expect(read(buildCollectionFilter("Road to IELTS")).test("Road to IELTS 2024")).toBe(true);
    expect(read(buildCollectionFilter("Actual Test")).test("Actual Test 1")).toBe(true);
  });
});

describe("BUG-01 student exam projection", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("strips acceptedAnswers and explanation for students", async () => {
    const examId = new mongoose.Types.ObjectId();
    const questionId = new mongoose.Types.ObjectId();
    const examDoc = {
      _id: examId,
      title: "Mock",
      durationMinutes: 60,
      status: "published",
      createdBy: new mongoose.Types.ObjectId(),
      toObject: () => ({
        _id: examId,
        title: "Mock",
        sections: [
          {
            skill: "listening",
            part: 1,
            title: "S1",
            mediaIds: [],
            questionGroups: [
              {
                groupType: "form_completion",
                instructions: "Complete the notes.",
                config: {},
                questions: [
                  {
                    _id: questionId,
                    questionNumber: 1,
                    prompt: "City?",
                    acceptedAnswers: ["london"],
                    explanation: "because the speaker said so",
                    mediaIds: [],
                    points: 1,
                  },
                ],
              },
            ],
          },
        ],
      }),
    };
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(examDoc),
    } as never);

    const result = await getById(examId.toString(), studentId, "student");
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain("acceptedAnswers");
    expect(serialized).not.toContain("explanation");
    expect(serialized).not.toContain("london");
    expect((result as { durationMinutes: number }).durationMinutes).toBe(60);
    expect((result as { status: string }).status).toBe("published");
  });

  it("denies a non-owner teacher even for published exams", async () => {
    const publishedExam = {
      _id: new mongoose.Types.ObjectId(),
      status: "published",
      createdBy: new mongoose.Types.ObjectId(),
      sections: [],
    };
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(publishedExam),
    } as never);

    await expect(getById("exam-123", "stranger-teacher", "teacher")).rejects.toThrow(
      ForbiddenError
    );
  });
});

describe("BUG-04 clone ownership", () => {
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
    const teacherId = new mongoose.Types.ObjectId();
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
});

describe("Exam kind immutability", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("throws EXAM_KIND_IMMUTABLE when updating kind on published exam via updateMetadata", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "mock",
      status: "published",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      updateMetadata(examId.toString(), { kind: "practice" }, teacherId.toString(), "teacher")
    ).rejects.toThrow("Không thể thay đổi loại đề thi sau khi đã xuất bản.");
  });

  it("throws EXAM_KIND_IMMUTABLE when updating kind on draft exam with existing attempts", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "mock",
      status: "draft",
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);

    await expect(
      update(examId.toString(), { kind: "practice" }, teacherId.toString(), "teacher")
    ).rejects.toThrow("Không thể thay đổi loại đề thi sau khi đã có bài tập hoặc lượt làm bài.");
  });
});

describe("scoringMode immutability", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("blocks changing scoringMode once attempts exist", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "mock",
      status: "published",
      scoringMode: "band",
      sections: [],
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    await expect(
      updateMetadata(examId.toString(), { scoringMode: "raw" }, teacherId.toString(), "teacher")
    ).rejects.toThrow("Không thể thay đổi cách chấm điểm sau khi đã có lượt làm bài.");
  });
});

describe("closed exam student access", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const examId = new mongoose.Types.ObjectId();

  it("allows a closed exam when the student already has an attempt", async () => {
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    await expect(
      canStudentAccessExam(studentId, {
        _id: examId,
        status: "closed",
        kind: "mock",
        createdBy: new mongoose.Types.ObjectId(),
      } as never)
    ).resolves.toBe(true);
  });

  it("denies a closed exam when the student never attempted it", async () => {
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      canStudentAccessExam(studentId, {
        _id: examId,
        status: "closed",
        kind: "practice",
        createdBy: new mongoose.Types.ObjectId(),
      } as never)
    ).resolves.toBe(false);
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

  it("clears a past closeAt when reopening", async () => {
    const mockExam = buildPublishableExam({
      status: "closed",
      closeAt: new Date(Date.now() - 60_000),
    });
    vi.spyOn(ExamModel, "findById")
      .mockResolvedValueOnce(mockExam as never)
      .mockResolvedValueOnce(mockExam as never);

    const result = await reopen(examId.toString(), teacherId.toString(), "teacher");

    expect(result.status).toBe("published");
    expect(result.clearedCloseAt).toBe(true);
    expect(mockExam.closeAt).toBeUndefined();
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

describe("editing live exams", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  function storedSections() {
    return [
      {
        _id: new mongoose.Types.ObjectId(),
        skill: "listening",
        part: 1,
        title: "Part 1",
        mediaIds: [],
        questionGroups: [
          {
            _id: new mongoose.Types.ObjectId(),
            groupType: "short_answer",
            instructions: "",
            config: {},
            questions: [
              {
                _id: new mongoose.Types.ObjectId(),
                questionNumber: 1,
                prompt: "Q1",
                acceptedAnswers: ["answer"],
                points: 40,
                explanation: null,
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ];
  }

  function inputSections(prompt = "Q1") {
    return [
      {
        skill: "listening" as const,
        part: 1,
        title: "Part 1",
        mediaIds: [],
        questionGroups: [
          {
            groupType: "short_answer" as const,
            instructions: "",
            config: {},
            questions: [
              {
                questionNumber: 1,
                prompt,
                acceptedAnswers: ["answer"],
                points: 40,
                mediaIds: [],
              },
            ],
          },
        ],
      },
    ];
  }

  function buildLiveExam(overrides: Record<string, unknown> = {}) {
    return {
      _id: examId,
      createdBy: teacherId,
      kind: "mock",
      status: "published",
      title: "Old title",
      durationMinutes: 60,
      sections: storedSections(),
      contentRevision: 5,
      save: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it("updates metadata on a published exam without bumping the revision", async () => {
    const mockExam = buildLiveExam();
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await update(
      examId.toString(),
      { title: "New title" },
      teacherId.toString(),
      "teacher"
    );

    expect(mockExam.title).toBe("New title");
    expect(mockExam.status).toBe("published");
    expect(mockExam.contentRevision).toBe(5);
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("updates published content, keeps the status and bumps the revision", async () => {
    const mockExam = buildLiveExam();
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await update(
      examId.toString(),
      { sections: inputSections("Q1 updated") },
      teacherId.toString(),
      "teacher"
    );

    expect(mockExam.status).toBe("published");
    expect(mockExam.contentRevision).toBe(6);
    expect(mockExam.sections[0].questionGroups[0].questions[0].prompt).toBe(
      "Q1 updated"
    );
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("updates a closed exam and keeps it closed", async () => {
    const mockExam = buildLiveExam({ status: "closed" });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await update(
      examId.toString(),
      { sections: inputSections("Q1 closed edit") },
      teacherId.toString(),
      "teacher"
    );

    expect(mockExam.status).toBe("closed");
    expect(mockExam.contentRevision).toBe(6);
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("does not bump the revision when only config key order changes", async () => {
    const stored = storedSections();
    stored[0].questionGroups[0].config = {
      maxWords: 2,
      options: ["a", "b"],
    } as never;
    const mockExam = buildLiveExam({ sections: stored });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await update(
      examId.toString(),
      {
        sections: [
          {
            _id: stored[0]._id.toString(),
            skill: "listening",
            part: 1,
            title: "Part 1",
            mediaIds: [],
            questionGroups: [
              {
                _id: stored[0].questionGroups[0]._id.toString(),
                groupType: "short_answer",
                instructions: "",
                config: { options: ["a", "b"], maxWords: 2 },
                questions: [
                  {
                    _id: stored[0].questionGroups[0].questions[0]._id.toString(),
                    questionNumber: 1,
                    prompt: "Q1",
                    acceptedAnswers: ["answer"],
                    points: 40,
                    mediaIds: [],
                  },
                ],
              },
            ],
          },
        ],
      },
      teacherId.toString(),
      "teacher"
    );

    expect(mockExam.contentRevision).toBe(5);
  });

  it("starts the revision at 1 when the exam has no revision yet", async () => {
    const mockExam = buildLiveExam({ contentRevision: undefined });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await update(
      examId.toString(),
      { sections: inputSections("Q1 first edit") },
      teacherId.toString(),
      "teacher"
    );

    expect(mockExam.contentRevision).toBe(1);
  });

  it("rejects invalid content on a live exam without saving", async () => {
    const mockExam = buildLiveExam();
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      update(
        examId.toString(),
        {
          sections: [
            {
              skill: "listening",
              part: 1,
              title: "Part 1",
              mediaIds: [],
              questionGroups: [
                {
                  groupType: "short_answer",
                  instructions: "",
                  config: {},
                  questions: [],
                },
              ],
            },
            {
              skill: "listening",
              part: 2,
              title: "Part 2",
              mediaIds: [],
              questionGroups: [
                {
                  groupType: "short_answer",
                  instructions: "",
                  config: {},
                  questions: [
                    {
                      questionNumber: 2,
                      prompt: "Q2",
                      acceptedAnswers: ["answer"],
                      points: 1,
                      mediaIds: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toThrow("Nhóm câu hỏi trong phần Part 1 không được để trống.");

    expect(mockExam.contentRevision).toBe(5);
    expect(mockExam.save).not.toHaveBeenCalled();
  });

  it("blocks sections/content edits on a published exam when attempts exist (BE-HIGH-04)", async () => {
    const mockExam = buildLiveExam();
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    await expect(
      update(
        examId.toString(),
        { sections: inputSections("Q1 edited key") },
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toMatchObject({ errorCode: "EXAM_CANNOT_EDIT_PUBLISHED" });

    expect(mockExam.save).not.toHaveBeenCalled();
    expect(mockExam.contentRevision).toBe(5);
  });

  it("blocks durationMinutes edits on published or closed exams (BE-HIGH-04)", async () => {
    const mockExam = buildLiveExam({ status: "published", durationMinutes: 60 });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      update(
        examId.toString(),
        { durationMinutes: 45 },
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toMatchObject({ errorCode: "EXAM_CANNOT_EDIT_PUBLISHED" });

    expect(mockExam.save).not.toHaveBeenCalled();
  });

  it("blocks listeningAudioMediaId changes via updateMetadata when published exam has attempts (BE-HIGH-04)", async () => {
    const oldAudioId = new mongoose.Types.ObjectId();
    const newAudioId = new mongoose.Types.ObjectId();
    const mockExam = buildLiveExam({
      status: "published",
      listeningAudioMediaId: oldAudioId,
      contentRevision: 3,
    });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    await expect(
      updateMetadata(
        examId.toString(),
        { listeningAudioMediaId: newAudioId.toString() },
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toMatchObject({ errorCode: "EXAM_CANNOT_EDIT_PUBLISHED" });

    expect(mockExam.listeningAudioMediaId).toBe(oldAudioId);
    expect(mockExam.contentRevision).toBe(3);
    expect(mockExam.save).not.toHaveBeenCalled();
  });

  it("updates listeningAudioMediaId and bumps contentRevision via updateMetadata when published exam has 0 attempts (BE-HIGH-04)", async () => {
    const newAudioId = new mongoose.Types.ObjectId();
    const mockExam = buildLiveExam({
      status: "published",
      listeningAudioMediaId: undefined,
      contentRevision: 3,
    });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await updateMetadata(
      examId.toString(),
      { listeningAudioMediaId: newAudioId.toString() },
      teacherId.toString(),
      "teacher"
    );

    expect(mockExam.listeningAudioMediaId?.toString()).toBe(newAudioId.toString());
    expect(mockExam.contentRevision).toBe(4);
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("does not query attempts or bump contentRevision when updateMetadata passes the same listeningAudioMediaId", async () => {
    const sameAudioId = new mongoose.Types.ObjectId();
    const mockExam = buildLiveExam({
      status: "published",
      listeningAudioMediaId: sameAudioId,
      contentRevision: 3,
    });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);
    const existsSpy = vi.spyOn(AttemptModel, "exists");

    await updateMetadata(
      examId.toString(),
      { listeningAudioMediaId: sameAudioId.toString(), title: "Renamed" },
      teacherId.toString(),
      "teacher"
    );

    expect(existsSpy).not.toHaveBeenCalled();
    expect(mockExam.contentRevision).toBe(3);
    expect(mockExam.title).toBe("Renamed");
    expect(mockExam.save).toHaveBeenCalled();
  });
});

describe("BE-HIGH-04 kindChanged, clone, BE-MED-02, BE-MED-09, BE-HIGH-05", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks kind change in update() when exam is not draft", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "mock",
      status: "published",
      sections: [],
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    await expect(
      update(examId.toString(), { kind: "practice" }, teacherId.toString(), "teacher")
    ).rejects.toMatchObject({ errorCode: "EXAM_KIND_IMMUTABLE" });
  });

  it("recomputes scoringMode and bandConversion when kind changes in update() and updateMetadata()", async () => {
    const draftMock = {
      _id: examId,
      createdBy: teacherId,
      kind: "mock",
      status: "draft",
      scoringMode: "band",
      bandConversion: { mode: "auto", readingType: "academic" },
      sections: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(draftMock as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await update(examId.toString(), { kind: "practice" }, teacherId.toString(), "teacher");
    expect(draftMock.kind).toBe("practice");
    expect(draftMock.scoringMode).toBe("raw");
    expect(draftMock.bandConversion).toBeUndefined();

    const draftPractice = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      status: "draft",
      scoringMode: "raw",
      bandConversion: undefined,
      sections: [],
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(draftPractice as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await updateMetadata(
      examId.toString(),
      { kind: "mock" },
      teacherId.toString(),
      "teacher"
    );
    expect(draftPractice.kind).toBe("mock");
    expect(draftPractice.scoringMode).toBe("band");
    expect(draftPractice.bandConversion).toBeDefined();
  });

  it("clone copies bannerUrl and strips _id from questionGroups, questions, and vocabularyItems", async () => {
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

  it("returns totalPages: 1 when exam list total is 0 (BE-MED-09)", async () => {
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          skip: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    } as never);
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);

    const res = await list(teacherId.toString(), "teacher", { page: 1, limit: 20 });
    expect(res.total).toBe(0);
    expect(res.totalPages).toBe(1);
  });

  it("populates question-level media with originalName and keeps TeacherQuestionItem.mediaIds as 24-hex strings (BE-HIGH-05)", async () => {
    const qMediaId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();
    const gId = new mongoose.Types.ObjectId();
    const sId = new mongoose.Types.ObjectId();

    const populatedDoc = {
      _id: qMediaId,
      key: "images/chart-1.png",
      type: "image",
      originalName: "chart-1.png",
    };

    const examDoc = {
      _id: examId,
      title: "Media Exam",
      durationMinutes: 60,
      status: "published",
      kind: "mock",
      scoringMode: "band",
      createdBy: teacherId,
      sections: [
        {
          _id: sId,
          skill: "writing",
          part: 1,
          title: "Task 1",
          mediaIds: [],
          questionGroups: [
            {
              _id: gId,
              groupType: "writing_task_1",
              instructions: "Describe the chart",
              config: {},
              questions: [
                {
                  _id: qId,
                  questionNumber: 1,
                  prompt: "Write 150 words",
                  acceptedAnswers: [],
                  points: 1,
                  mediaIds: [populatedDoc],
                },
              ],
            },
          ],
        },
      ],
      toObject() {
        return this;
      },
    };

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(examDoc),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([populatedDoc]),
    } as never);
    vi.spyOn(minioConfig, "presignGetObject").mockResolvedValueOnce(
      "https://cdn.example.com/presigned/chart-1.png"
    );
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

    const detail = (await getById(
      examId.toString(),
      teacherId.toString(),
      "teacher"
    )) as {
      sections: Array<{
        questionGroups: Array<{
          questions: Array<{ mediaIds: string[]; media?: Array<{ originalName: string; url: string }> }>;
        }>;
      }>;
    };

    const q = detail.sections[0].questionGroups[0].questions[0];
    expect(q.mediaIds).toEqual([qMediaId.toString()]);
    expect(q.media).toHaveLength(1);
    expect(q.media?.[0]).toMatchObject({
      id: qMediaId.toString(),
      originalName: "chart-1.png",
      url: "https://cdn.example.com/presigned/chart-1.png",
    });
  });
});

