import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import * as minioConfig from "../../config/minio.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { MediaModel } from "../media/media.model.js";
import { ExamModel, type IExam } from "./exam.model.js";
import {
  applyExamMetadataFields,
  create,
  getById,
  list,
  resolveExamScoringUpdate,
  update,
  updateCurriculum,
  updateMetadata,
  updateResources,
} from "./exam.service.js";

function mockExamFindChain(exams: unknown[], onQuery?: (query: unknown) => void) {
  const limitSpy = vi.fn().mockResolvedValue(exams);
  const skipSpy = vi.fn().mockReturnValue({ limit: limitSpy });
  const sortSpy = vi.fn().mockReturnValue({ skip: skipSpy });
  const collationSpy = vi.fn();
  const selectSpy = vi.fn();

  const chain = {
    select: selectSpy,
    collation: collationSpy,
    sort: sortSpy,
    skip: skipSpy,
    limit: limitSpy,
  };
  selectSpy.mockReturnValue(chain);
  collationSpy.mockReturnValue(chain);

  vi.spyOn(ExamModel, "find").mockImplementationOnce((query: unknown) => {
    onQuery?.(query);
    return chain as never;
  });

  return { selectSpy, collationSpy, sortSpy, skipSpy, limitSpy };
}

const originalBucketPolicy = env.MINIO_BUCKET_POLICY;

afterEach(() => {
  env.MINIO_BUCKET_POLICY = originalBucketPolicy;
  minioConfig.clearPresignCache();
  vi.restoreAllMocks();
});

describe("create", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  it("creates a mock exam with band scoringMode and default bandConversion", async () => {
    let createdDoc: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "create").mockImplementationOnce((doc: unknown) => {
      createdDoc = doc as Record<string, unknown>;
      return Promise.resolve({
        _id: new mongoose.Types.ObjectId(),
        ...createdDoc,
      }) as never;
    });

    const summary = await create(
      {
        title: "Mock 1",
        durationMinutes: 60,
        sections: [],
        bannerUrl: "uploads/banners/hero.png",
      } as never,
      teacherId
    );

    expect(summary.kind).toBe("mock");
    expect(summary.scoringMode).toBe("band");
    expect(summary.bandConversion).toEqual({ mode: "auto", readingType: "academic" });
    expect(String(createdDoc?.bannerUrl)).toContain("uploads/banners/hero.png");
  });

  it("forces scoringMode='raw' and omits bandConversion for practice exams", async () => {
    let createdDoc: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "create").mockImplementationOnce((doc: unknown) => {
      createdDoc = doc as Record<string, unknown>;
      return Promise.resolve({
        _id: new mongoose.Types.ObjectId(),
        ...createdDoc,
      }) as never;
    });

    const summary = await create(
      {
        title: "Practice 1",
        kind: "practice",
        scoringMode: "band",
        durationMinutes: 20,
        sections: [],
      } as never,
      teacherId
    );

    expect(summary.kind).toBe("practice");
    expect(summary.scoringMode).toBe("raw");
    expect(createdDoc?.bandConversion).toBeUndefined();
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
    mockExamFindChain([], (query) => {
      capturedQuery = query;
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

    mockExamFindChain(exams);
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

    mockExamFindChain([exam]);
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

  function mockExamPage(exams: unknown[], onQuery?: (query: unknown) => void) {
    const spies = mockExamFindChain(exams, onQuery);
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(exams.length as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([] as never);
    vi.spyOn(AssignmentModel, "distinct").mockResolvedValueOnce([] as never);
    return spies;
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

  it("returns totalPages: 1 when exam list total is 0 (BE-MED-09)", async () => {
    mockExamFindChain([]);
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);

    const res = await list(teacherId, "teacher", { page: 1, limit: 20 });
    expect(res.total).toBe(0);
    expect(res.totalPages).toBe(1);
  });

  it("filters by hasCollection='true' and hasCollection='false' without colliding with search", async () => {
    let capturedTrueQuery: unknown;
    mockExamPage([], (query) => {
      capturedTrueQuery = query;
    });
    await list(teacherId, "teacher", {
      hasCollection: "true",
      search: "cam",
      page: 1,
      limit: 10,
    });
    const andTrue = (capturedTrueQuery as { $and?: Array<Record<string, unknown>> }).$and;
    expect(andTrue).toHaveLength(2);
    expect(andTrue?.[0]).toEqual({
      "curriculum.collectionName": { $exists: true, $nin: [null, ""] },
    });
    expect(andTrue?.[1]).toHaveProperty("$or");

    let capturedFalseQuery: unknown;
    mockExamPage([], (query) => {
      capturedFalseQuery = query;
    });
    await list(teacherId, "teacher", {
      hasCollection: "false",
      page: 1,
      limit: 10,
    });
    const andFalse = (capturedFalseQuery as { $and?: Array<Record<string, unknown>> }).$and;
    expect(andFalse).toEqual([
      {
        $or: [
          { "curriculum.collectionName": { $exists: false } },
          { "curriculum.collectionName": null },
          { "curriculum.collectionName": "" },
        ],
      },
    ]);
  });
});

describe("BUG-01 student exam projection & BE-HIGH-05 getById", () => {
  const studentId = new mongoose.Types.ObjectId().toString();
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("strips acceptedAnswers and explanation for students", async () => {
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

  it("presigns internal Exam.bannerUrl under private policy, passes external URLs, returns null when absent, and normalizes under public-read", async () => {
    const baseExamDoc = (bannerUrl?: string | null) => ({
      _id: examId,
      title: "Banner Exam",
      bannerUrl: bannerUrl ?? undefined,
      durationMinutes: 60,
      status: "draft",
      kind: "mock",
      scoringMode: "band",
      createdBy: teacherId,
      sections: [],
    });

    // 1. Private policy + internal MinIO bannerUrl -> presigned URL
    env.MINIO_BUCKET_POLICY = "private";
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi
        .fn()
        .mockResolvedValue(
          baseExamDoc(`${env.PUBLIC_MEDIA_URL}/uploads/banners/cover.png`)
        ),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    const presignSpy = vi
      .spyOn(minioConfig.minioPresignClient, "presignedGetObject")
      .mockResolvedValueOnce(
        "https://signed.example.com/ielts-media/uploads/banners/cover.png?X-Amz-Signature=sig"
      );

    const privateDetail = (await getById(
      examId.toString(),
      teacherId.toString(),
      "teacher"
    )) as { bannerUrl?: string | null };
    expect(privateDetail.bannerUrl).toBe(
      "https://signed.example.com/ielts-media/uploads/banners/cover.png?X-Amz-Signature=sig"
    );
    expect(presignSpy).toHaveBeenCalledTimes(1);

    // 2. Private policy + external URL -> passed through untouched
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi
        .fn()
        .mockResolvedValue(baseExamDoc("https://images.unsplash.com/photo-123")),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

    const externalDetail = (await getById(
      examId.toString(),
      teacherId.toString(),
      "teacher"
    )) as { bannerUrl?: string | null };
    expect(externalDetail.bannerUrl).toBe("https://images.unsplash.com/photo-123");
    expect(presignSpy).toHaveBeenCalledTimes(1);

    // 3. Absent bannerUrl -> null
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(baseExamDoc(null)),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

    const absentDetail = (await getById(
      examId.toString(),
      teacherId.toString(),
      "teacher"
    )) as { bannerUrl?: string | null };
    expect(absentDetail.bannerUrl).toBeNull();

    // 4. Public-read policy + signed internal URL -> normalized permanent public URL
    env.MINIO_BUCKET_POLICY = "public-read";
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi
        .fn()
        .mockResolvedValue(
          baseExamDoc(
            `${env.PUBLIC_MEDIA_URL}/uploads/banners/public.png?X-Amz-Signature=old`
          )
        ),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

    const publicDetail = (await getById(
      examId.toString(),
      teacherId.toString(),
      "teacher"
    )) as { bannerUrl?: string | null };
    expect(publicDetail.bannerUrl).toBe(
      `${env.PUBLIC_MEDIA_URL.replace(/\/+$/, "")}/uploads/banners/public.png`
    );
    expect(presignSpy).toHaveBeenCalledTimes(1);
  });
});

describe("Exam kind immutability & scoringMode immutability", () => {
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

describe("editing live exams (update & updateMetadata)", () => {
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

  it("does not mutate exam.kind prematurely when updateMetadata rejects on invalid bandConversion", async () => {
    const draftPractice = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      status: "draft",
      scoringMode: "raw",
      sections: [],
      save: vi.fn(),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(draftPractice as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      updateMetadata(
        examId.toString(),
        {
          kind: "mock",
          bandConversion: {
            mode: "custom",
            readingType: "academic",
            listeningThresholds: [{ minRaw: 10, band: 9 }, { minRaw: 20, band: 5 }],
          },
        } as never,
        teacherId.toString(),
        "teacher"
      )
    ).rejects.toMatchObject({ errorCode: "EXAM_BAND_CONVERSION_INVALID" });

    expect(draftPractice.kind).toBe("practice");
    expect(draftPractice.save).not.toHaveBeenCalled();
  });
});

describe("updateResources & updateCurriculum", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();

  it("updateResources merges partial fields and clears vocabularyItems when null/empty", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      postSubmissionResources: {
        solutionVideoUrl: "https://youtu.be/old",
        solutionNotes: "Keep me",
        vocabularyItems: [{ word: "old", meaning: "cũ" }],
      },
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const updated = await updateResources(
      examId.toString(),
      { solutionVideoUrl: "https://youtu.be/new", vocabularyItems: [] },
      teacherId.toString(),
      "teacher"
    );

    expect(updated).toEqual({
      solutionVideoUrl: "https://youtu.be/new",
      solutionDocumentUrl: undefined,
      solutionNotes: "Keep me",
      vocabularyItems: [],
    });
    expect(mockExam.save).toHaveBeenCalled();
  });

  it("updateCurriculum syncs section.part and default section title for single-section reading/listening practice", async () => {
    const mockExam = {
      _id: examId,
      createdBy: teacherId,
      kind: "practice",
      sections: [{ skill: "reading", part: 1, title: "Reading Passage 1" }],
      curriculum: { collectionName: "Cam 18", part: 1 },
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce(mockExam as never);

    const result = await updateCurriculum(
      examId.toString(),
      { collectionName: "Cam 18", testNumber: 2, part: 3 },
      teacherId.toString(),
      "teacher"
    );

    expect(result).toMatchObject({ collectionName: "Cam 18", testNumber: 2, part: 3 });
    expect(mockExam.sections[0].part).toBe(3);
    expect(mockExam.sections[0].title).toBe("Reading Passage 3");
    expect(mockExam.save).toHaveBeenCalled();
  });
});

describe("resolveExamScoringUpdate & applyExamMetadataFields", () => {
  it("resolveExamScoringUpdate preserves existing scoring when unchanged and forces raw for practice", async () => {
    const unchanged = await resolveExamScoringUpdate(
      { kind: "mock", scoringMode: "band", bandConversion: { mode: "auto", readingType: "academic" } },
      {},
      "mock",
      false,
      async () => false
    );
    expect(unchanged.shouldRecomputeScoring).toBe(false);

    const switched = await resolveExamScoringUpdate(
      { kind: "mock", scoringMode: "band", bandConversion: { mode: "auto", readingType: "academic" } },
      {},
      "practice",
      true,
      async () => false
    );
    expect(switched).toEqual({
      shouldRecomputeScoring: true,
      nextScoringMode: "raw",
      nextBandConversion: undefined,
    });
  });

  it("applyExamMetadataFields applies resolved metadata fields onto exam document", () => {
    const audioId = new mongoose.Types.ObjectId();
    const exam = {
      kind: "mock",
      title: "Old",
      scoringMode: "band",
    } as unknown as IExam;

    applyExamMetadataFields(
      exam,
      {
        title: "New",
        description: "Desc",
        bannerUrl: "uploads/banners/b.png",
        disableTextSelection: true,
        listeningAudioMediaId: audioId.toString(),
        isPremium: true,
        openAt: "2026-01-01T00:00:00.000Z",
        closeAt: null,
      },
      {
        kindChanged: true,
        nextKind: "practice",
        nextListeningAudioMediaId: audioId,
        scoring: {
          shouldRecomputeScoring: true,
          nextScoringMode: "raw",
          nextBandConversion: undefined,
        },
        nextCurriculum: { collectionName: "Cam 19", part: 2 },
        applyCurriculum: true,
        nextOpenAt: new Date("2026-01-01T00:00:00.000Z"),
        nextCloseAt: undefined,
      }
    );

    expect(exam.kind).toBe("practice");
    expect(exam.title).toBe("New");
    expect(exam.description).toBe("Desc");
    expect(exam.bannerUrl).toContain("uploads/banners/b.png");
    expect(exam.disableTextSelection).toBe(true);
    expect(exam.listeningAudioMediaId).toBe(audioId);
    expect(exam.isPremium).toBe(true);
    expect(exam.scoringMode).toBe("raw");
    expect(exam.bandConversion).toBeUndefined();
    expect(exam.curriculum).toEqual({ collectionName: "Cam 19", part: 2 });
    expect(exam.openAt).toEqual(new Date("2026-01-01T00:00:00.000Z"));
    expect(exam.closeAt).toBeUndefined();
  });
});
