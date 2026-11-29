import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { clearPresignCache, minioPresignClient } from "../../config/minio.js";
import { env } from "../../config/env.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import {
  exportWeeklyReportCsv,
  getClassWeeklyReport,
  getMondayKey,
  getPracticeCatalog,
  getPracticeHeatmap,
  toVnDateKey,
} from "./practice.service.js";

beforeEach(() => {
  vi.restoreAllMocks();
  clearPresignCache();
  vi.spyOn(WritingReviewModel, "find").mockReturnValue({
    select: vi.fn().mockReturnThis(), lean: vi.fn().mockResolvedValue([]),
  } as never);
});

function mockCatalogExamQuery(exams: unknown[], total = exams.length) {
  vi.spyOn(ExamModel, "find").mockReturnValueOnce({
    select: vi.fn().mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        skip: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce(exams),
          }),
        }),
      }),
    }),
  } as never);
  vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(total as never);
}

function mockCatalogAttemptQuery(attempts: unknown[]) {
  vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
    select: vi.fn().mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(attempts),
    }),
  } as never);
}

function mockHeatmapAttemptQuery(attempts: unknown[]) {
  vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
    select: vi.fn().mockReturnValueOnce({
      populate: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(attempts),
      }),
    }),
  } as never);
}

describe("Vietnam Timezone and Date Helpers", () => {
  it("converts 2026-10-22T17:30:00Z to 2026-10-23 in Vietnam timezone (UTC+7)", () => {
    const dateUtc = new Date("2026-10-22T17:30:00Z");
    const vnKey = toVnDateKey(dateUtc);
    expect(vnKey).toBe("2026-10-23");
  });

  it("converts 2026-10-22T16:59:59Z to 2026-10-22 in Vietnam timezone (UTC+7)", () => {
    const dateUtc = new Date("2026-10-22T16:59:59Z");
    const vnKey = toVnDateKey(dateUtc);
    expect(vnKey).toBe("2026-10-22");
  });

  it("correctly identifies Monday for any date", () => {
    // 2026-10-22 is Thursday -> Monday is 2026-10-19
    expect(getMondayKey("2026-10-22")).toBe("2026-10-19");
    // 2026-10-25 is Sunday -> Monday is 2026-10-19
    expect(getMondayKey("2026-10-25")).toBe("2026-10-19");
    // 2026-10-19 is Monday -> Monday is 2026-10-19
    expect(getMondayKey("2026-10-19")).toBe("2026-10-19");
  });
});

describe("Practice Catalog", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("returns published practice items with student progress", async () => {
    const exam1Id = new mongoose.Types.ObjectId();
    const exam2Id = new mongoose.Types.ObjectId();

    const mockExams = [
      {
        _id: exam1Id,
        title: "Cam 18 - T1 - P1",
        durationMinutes: 20,
        createdAt: new Date("2026-10-01T08:00:00Z"),
        kind: "practice",
        curriculum: { collectionName: "Cam 18", testNumber: 1, part: 1, orderIndex: 1 },
        sections: [
          {
            skill: "reading",
            questionGroups: [
              {
                questions: [{ points: 1 }, { points: 1 }, { points: 1 }],
              },
            ],
          },
        ],
      },
      {
        _id: exam2Id,
        title: "Cam 18 - T1 - P2",
        durationMinutes: 20,
        kind: "practice",
        curriculum: { collectionName: "Cam 18", testNumber: 1, part: 2, orderIndex: 2 },
        sections: [
          {
            skill: "reading",
            questionGroups: [
              {
                questions: [{ points: 1 }, { points: 1 }],
              },
            ],
          },
        ],
      },
    ];

    mockCatalogExamQuery(mockExams);

    const mockAttempts = [
      {
        _id: new mongoose.Types.ObjectId(),
        examId: exam1Id,
        status: "submitted",
        submittedAt: new Date("2026-10-20T10:00:00Z"),
        scores: { readingRaw: 3 },
        questionCount: 3,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        examId: exam2Id,
        status: "in_progress",
        startedAt: new Date(),
      },
    ];

    mockCatalogAttemptQuery(mockAttempts);

    vi.spyOn(CollectionModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([]),
    } as never);

    const result = await getPracticeCatalog(studentId, {});

    expect(result.items).toHaveLength(2);
    expect(result.items[0].progress.status).toBe("completed");
    expect(result.items[0].progress.rawScore).toBe(3);
    expect(result.items[0].progress.percentage).toBe(100);

    expect(result.items[1].progress.status).toBe("in_progress");
    expect(result.items[0].createdAt).toEqual(new Date("2026-10-01T08:00:00Z"));
  });

  it("propagates inherited isPremium from parent collection and flags postSubmissionResources", async () => {
    const parentId = new mongoose.Types.ObjectId();
    const childId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    mockCatalogExamQuery([
      {
        _id: examId,
        title: "IELTS Plus Vol 2 - T1",
        durationMinutes: 20,
        kind: "practice",
        isPremium: false,
        curriculum: { collectionName: "Vol 2 Sub" },
        postSubmissionResources: { solutionVideoUrl: "https://youtu.be/abc" },
        sections: [{ skill: "reading", part: 1, questionGroups: [] }],
      },
    ]);

    mockCatalogAttemptQuery([]);

    vi.spyOn(CollectionModel, "find").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue([
        { _id: parentId, name: "IELTS Plus", parentId: null, isPremium: true },
        { _id: childId, name: "Vol 2 Sub", parentId, isPremium: false },
      ]),
    } as never);

    const result = await getPracticeCatalog(studentId, {});
    expect(result.items).toHaveLength(1);
    expect(result.items[0].isPremium).toBe(true);
    expect(result.items[0].hasPostSubmissionResources).toBe(true);
  });

  it("returns a writing practice with completed progress and no raw score", async () => {
    const writingExamId = new mongoose.Types.ObjectId();

    mockCatalogExamQuery([
      {
        _id: writingExamId,
        title: "Writing Task 2 - Environment",
        durationMinutes: 40,
        kind: "practice",
        sections: [
          {
            skill: "writing",
            part: 2,
            title: "Writing Task 2",
            questionGroups: [
              { groupType: "writing_task_2", questions: [{ points: 1 }] },
            ],
          },
        ],
      },
    ]);

    mockCatalogAttemptQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        examId: writingExamId,
        status: "submitted",
        submittedAt: new Date("2026-10-20T10:00:00Z"),
        scores: {},
        questionCount: 0,
        totalPoints: 0,
      },
    ]);

    const result = await getPracticeCatalog(studentId, { skill: "writing" });

    expect(ExamModel.find).toHaveBeenLastCalledWith(
      expect.objectContaining({ "sections.skill": "writing", status: "published" })
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].skills).toEqual(["writing"]);
    expect(result.items[0].progress.status).toBe("completed");
    expect(result.items[0].progress.rawScore).toBeUndefined();
    expect(result.items[0].progress.percentage).toBeUndefined();
    expect(result.items[0].progress.writingReviewStatus).toBe("pending");
  });

  it("treats expired attempts as completed, clamps legacy writing totalPoints to 0, presigns private banners, and supports bounded pagination", async () => {
    const readingExamId = new mongoose.Types.ObjectId();
    const writingExamId = new mongoose.Types.ObjectId();

    const skipMock = vi.fn().mockReturnThis();
    const limitMock = vi.fn().mockReturnThis();
    const leanMock = vi.fn().mockResolvedValue([
      {
        _id: readingExamId,
        title: "Reading Timed Out",
        bannerUrl: `${env.PUBLIC_MEDIA_URL}/uploads/banner-1.jpg`,
        durationMinutes: 20,
        kind: "practice",
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "P1",
            questionGroups: [{ questions: [{ points: 1 }, { points: 1 }] }],
          },
        ],
      },
      {
        _id: writingExamId,
        title: "Writing Legacy Points",
        bannerUrl: "https://images.unsplash.com/photo-12345",
        durationMinutes: 40,
        kind: "practice",
        sections: [
          {
            skill: "writing",
            part: 2,
            title: "Task 2",
            questionGroups: [{ groupType: "writing_task_2", questions: [{ points: 1 }] }],
          },
        ],
      },
    ]);

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnValue({
        skip: skipMock,
        limit: limitMock,
        lean: leanMock,
      }),
    } as never);
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(12 as never);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          {
            _id: new mongoose.Types.ObjectId(),
            examId: readingExamId,
            status: "expired",
            submittedAt: new Date("2026-10-20T10:00:00Z"),
            scores: { readingRaw: 2 },
            totalPoints: 2,
          },
          {
            _id: new mongoose.Types.ObjectId(),
            examId: writingExamId,
            status: "expired",
            submittedAt: new Date("2026-10-20T11:00:00Z"),
            scores: {},
            totalPoints: 1, // legacy pre-M1-BE-2 bug
          },
        ]),
      }),
    } as never);

    vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValueOnce(
      "https://signed.example.com/uploads/banner-1.jpg?X-Amz-Signature=abc"
    );

    const result = await getPracticeCatalog(studentId, { page: 2, limit: 5 });

    expect(skipMock).toHaveBeenCalledWith(5);
    expect(limitMock).toHaveBeenCalledWith(5);
    expect(result.pagination).toEqual({
      total: 12,
      page: 2,
      limit: 5,
      totalPages: 3,
    });
    expect(result.items[0].progress.status).toBe("completed");
    expect(result.items[0].progress.percentage).toBe(100);
    if (env.MINIO_BUCKET_POLICY === "private") {
      expect(result.items[0].bannerUrl).toContain("X-Amz-Signature=abc");
    }
    expect(result.items[1].bannerUrl).toBe("https://images.unsplash.com/photo-12345");
    expect(result.items[1].progress.status).toBe("completed");
    expect(result.items[1].progress.totalPoints).toBeUndefined();
    expect(result.items[1].progress.percentage).toBeUndefined();
  });

  it("filters by questionType, part, and status pre-pagination with in_progress > completed > not_started priority", async () => {
    const inProgressExamId = new mongoose.Types.ObjectId();
    const completedExamId = new mongoose.Types.ObjectId();

    // First call: status=in_progress (exam has both submitted and in_progress attempts -> must qualify for in_progress)
    vi.spyOn(AttemptModel, "find")
      .mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { examId: inProgressExamId, status: "submitted" },
            { examId: inProgressExamId, status: "in_progress" },
            { examId: completedExamId, status: "expired" },
          ]),
        }),
      } as never)
      .mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { _id: new mongoose.Types.ObjectId(), examId: inProgressExamId, status: "in_progress" },
          ]),
        }),
      } as never);

    let capturedFilter: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "find").mockImplementationOnce((filter: unknown) => {
      capturedFilter = filter as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          lean: vi.fn().mockResolvedValue([
            {
              _id: inProgressExamId,
              title: "TFNG Practice",
              durationMinutes: 20,
              kind: "practice",
              sections: [
                {
                  skill: "reading",
                  part: 1,
                  questionGroups: [{ groupType: "true_false_not_given", questions: [{ points: 1 }] }],
                },
              ],
            },
          ]),
        }),
      } as never;
    });
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const res = await getPracticeCatalog(studentId, {
      questionType: "true_false_not_given",
      part: 1,
      status: "in_progress",
      page: 1,
      limit: 10,
    });

    expect(capturedFilter?.["sections.questionGroups.groupType"]).toBe("true_false_not_given");
    expect(capturedFilter?.$and).toHaveLength(2);
    expect((capturedFilter?.$and as Array<Record<string, unknown>>)[1]).toEqual({
      _id: { $in: [inProgressExamId] },
    });
    expect(res.pagination.total).toBe(1);
    expect(res.items[0].progress.status).toBe("in_progress");

    // Second call: status=completed must exclude inProgressExamId and only include completedExamId
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { examId: inProgressExamId, status: "submitted" },
          { examId: inProgressExamId, status: "in_progress" },
          { examId: completedExamId, status: "expired" },
        ]),
      }),
    } as never);

    let completedFilter: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "find").mockImplementationOnce((filter: unknown) => {
      completedFilter = filter as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          lean: vi.fn().mockResolvedValue([]),
        }),
      } as never;
    });
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await getPracticeCatalog(studentId, { status: "completed" });
    expect(completedFilter?.$and).toEqual([{ _id: { $in: [completedExamId] } }]);

    // Third call: status=not_started excludes both touched exam IDs
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { examId: inProgressExamId, status: "in_progress" },
          { examId: completedExamId, status: "submitted" },
        ]),
      }),
    } as never);
    let notStartedFilter: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "find").mockImplementationOnce((filter: unknown) => {
      notStartedFilter = filter as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          lean: vi.fn().mockResolvedValue([]),
        }),
      } as never;
    });
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await getPracticeCatalog(studentId, { status: "not_started" });
    expect(notStartedFilter?.$and).toEqual([
      { _id: { $nin: [inProgressExamId, completedExamId] } },
    ]);
  });
});

describe("Practice Heatmap", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("keeps dismissed false positives in the streak and excludes confirmed violations and required retakes", async () => {
    const day = toVnDateKey(new Date());
    const attempts = ["dismissed_false_positive", "confirmed_violation", "retake_required"].map((status) => ({
      examKind: "practice", skills: ["reading"], submittedAt: new Date(), suspicious: true,
      antiCheatReview: { status },
    }));
    const find = vi.spyOn(AttemptModel, "find").mockImplementationOnce((filter) => {
      const excluded = (filter as { "antiCheatReview.status": { $nin: string[] } })["antiCheatReview.status"].$nin;
      return {
        select: vi.fn().mockReturnThis(), populate: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValue(attempts.filter((attempt) => !excluded.includes(attempt.antiCheatReview.status))),
      } as never;
    });
    const result = await getPracticeHeatmap({ id: studentId, role: "student" }, { from: day, to: day });
    expect(find.mock.calls[0]?.[0]).not.toHaveProperty("suspicious");
    expect(result.days[0]).toMatchObject({ reading: 1, status: "reading_only" });
    expect(result.streak.current).toBe(1);
  });

  it("throws ForbiddenError when a student tries to view another student's heatmap", async () => {
    await expect(
      getPracticeHeatmap(
        { id: studentId, role: "student" },
        { studentId: "another-student-id" }
      )
    ).rejects.toThrow(ForbiddenError);
  });

  it("throws ForbiddenError when teacher views student from another class", async () => {
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      getPracticeHeatmap(
        { id: new mongoose.Types.ObjectId().toHexString(), role: "teacher" },
        { studentId }
      )
    ).rejects.toThrow(ForbiddenError);
  });

  it("trims whitespace in query.studentId before validating or checking staff access", async () => {
    const teacherId = new mongoose.Types.ObjectId().toHexString();
    const canViewSpy = vi.spyOn(ClassModel, "exists");

    await expect(
      getPracticeHeatmap(
        { id: teacherId, role: "teacher" },
        { studentId: "   " }
      )
    ).rejects.toThrow(BadRequestError);
    expect(canViewSpy).not.toHaveBeenCalled();

    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);
    mockHeatmapAttemptQuery([]);

    const result = await getPracticeHeatmap(
      { id: teacherId, role: "teacher" },
      { studentId: `  ${studentId}  `, from: "2026-10-20", to: "2026-10-20" }
    );

    expect(result.days).toHaveLength(1);
    expect(result.days[0].status).toBe("none");
  });

  it("allows a teacher to view a student they assigned directly", async () => {
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    mockHeatmapAttemptQuery([]);

    const result = await getPracticeHeatmap(
      { id: new mongoose.Types.ObjectId().toHexString(), role: "teacher" },
      { studentId, from: "2026-10-20", to: "2026-10-20" }
    );

    expect(result.days).toHaveLength(1);
    expect(result.days[0].status).toBe("none");
  });

  it("calculates both, listening_only, reading_only, and none statuses correctly", async () => {
    // 2026-10-20: both (L + R)
    // 2026-10-21: reading only
    // 2026-10-22: none
    const attempts = [
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(studentId),
        examKind: "practice",
        skills: ["listening"],
        status: "submitted",
        submittedAt: new Date("2026-10-20T03:00:00Z"), // 10:00 VN
      },
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(studentId),
        examKind: "practice",
        skills: ["reading"],
        status: "submitted",
        submittedAt: new Date("2026-10-20T04:00:00Z"), // 11:00 VN
      },
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(studentId),
        examKind: "practice",
        skills: ["reading"],
        status: "submitted",
        submittedAt: new Date("2026-10-21T05:00:00Z"), // 12:00 VN
      },
      // Mock attempt on 2026-10-21 should be ignored:
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(studentId),
        examKind: "mock",
        skills: ["listening"],
        status: "submitted",
        submittedAt: new Date("2026-10-21T06:00:00Z"),
      },
    ];

    mockHeatmapAttemptQuery(attempts);

    const result = await getPracticeHeatmap(
      { id: studentId, role: "student" },
      { from: "2026-10-20", to: "2026-10-22" }
    );

    expect(result.days).toHaveLength(3);
    const day20 = result.days.find((d) => d.date === "2026-10-20");
    const day21 = result.days.find((d) => d.date === "2026-10-21");
    const day22 = result.days.find((d) => d.date === "2026-10-22");

    expect(day20?.status).toBe("both");
    expect(day20?.listening).toBe(1);
    expect(day20?.reading).toBe(1);

    expect(day21?.status).toBe("reading_only");
    expect(day21?.listening).toBe(0);
    expect(day21?.reading).toBe(1);

    expect(day22?.status).toBe("none");
  });

  it("counts writing practice attempts separately from listening/reading", async () => {
    mockHeatmapAttemptQuery([
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(studentId),
        examKind: "practice",
        skills: ["writing"],
        status: "submitted",
        submittedAt: new Date("2026-10-22T03:00:00Z"), // 10:00 VN
        examId: { kind: "practice", sections: [{ skill: "writing" }] },
      },
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: new mongoose.Types.ObjectId(studentId),
        examKind: "practice",
        skills: ["reading", "writing"],
        status: "submitted",
        submittedAt: new Date("2026-10-22T04:00:00Z"),
        examId: { kind: "practice", sections: [{ skill: "reading" }, { skill: "writing" }] },
      },
    ]);

    const result = await getPracticeHeatmap(
      { id: studentId, role: "student" },
      { from: "2026-10-22", to: "2026-10-22" }
    );

    expect(result.days[0].writing).toBe(2);
    expect(result.days[0].reading).toBe(1);
    // The heatmap status stays keyed on listening/reading.
    expect(result.days[0].status).toBe("reading_only");
  });

  it("includes expired attempts and counts writing-only days in current and longest streaks", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-22T08:00:00Z")); // 2026-10-22 VN

      vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          populate: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValue([
              {
                examKind: "practice",
                skills: ["writing"],
                status: "expired",
                submittedAt: new Date("2026-10-20T03:00:00Z"),
              },
              {
                examKind: "practice",
                skills: ["writing"],
                status: "submitted",
                submittedAt: new Date("2026-10-21T03:00:00Z"),
              },
              {
                examKind: "practice",
                skills: ["reading"],
                status: "expired",
                submittedAt: new Date("2026-10-22T03:00:00Z"),
              },
            ]),
          }),
        }),
      } as never);

      const result = await getPracticeHeatmap(
        { id: studentId, role: "student" },
        { from: "2026-10-20", to: "2026-10-22" }
      );

      expect(result.days[0].status).toBe("none");
      expect(result.days[0].writing).toBe(1);
      expect(result.days[1].status).toBe("none");
      expect(result.days[1].writing).toBe(1);
      expect(result.days[2].status).toBe("reading_only");
      expect(result.streak.current).toBe(3);
      expect(result.streak.longest).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Weekly Report & CSV", () => {
  it("formats CSV correctly with Vietnamese header and escapes cells", () => {
    const mockReport = {
      class: { id: "c1", name: "IELTS Fighter", code: "IF-01" },
      week: { from: "2026-10-19", to: "2026-10-25", timezone: "Asia/Ho_Chi_Minh" },
      students: [
        {
          student: { id: "s1", fullName: "Nguyễn, Văn A" },
          days: [
            { date: "2026-10-19", status: "both" as const, listening: 1, reading: 1, practiceCount: 2, mockCount: 0 },
            { date: "2026-10-20", status: "reading_only" as const, listening: 0, reading: 1, practiceCount: 1, mockCount: 0 },
            { date: "2026-10-21", status: "none" as const, listening: 0, reading: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-22", status: "none" as const, listening: 0, reading: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-23", status: "none" as const, listening: 0, reading: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-24", status: "none" as const, listening: 0, reading: 0, practiceCount: 0, mockCount: 0 },
            { date: "2026-10-25", status: "none" as const, listening: 0, reading: 0, practiceCount: 0, mockCount: 0 },
          ],
          assignmentsDue: 3,
          assignmentsCompleted: 2,
          completionRate: 0.67,
          practiceAttempts: 3,
          practiceAccuracy: 85,
          mockAverageBand: 6.5,
        },
      ],
      totals: {
        students: 1,
        assignmentsDue: 3,
        assignmentsCompleted: 2,
        completionRate: 0.67,
      },
    };

    const csv = exportWeeklyReportCsv(mockReport);
    expect(csv).toContain("Học sinh,Thứ 2,Thứ 3,Thứ 4,Thứ 5,Thứ 6,Thứ 7,Chủ nhật,Bài tập đến hạn,Bài tập đã nộp,Tỷ lệ hoàn thành,Bài luyện tập,Độ chính xác luyện tập,Điểm TB đề thi");
    expect(csv).toContain('"Nguyễn, Van A"'.replace("Van", "Văn"));
    expect(csv).toContain("L1/R1");
    expect(csv).toContain("R1");
    expect(csv).toContain("67%");
    expect(csv).toContain("85%");
    expect(csv).toContain("6.5");
  });

  it("includes expired attempts in completion/cells and excludes writing-only attempts from practiceAccuracy", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const assignId = new mongoose.Types.ObjectId();

    await expect(
      getClassWeeklyReport({ id: teacherId.toString(), role: "teacher" }, "bad-id")
    ).rejects.toThrow(BadRequestError);

    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue({
            _id: classId,
            name: "Class W",
            code: "CW",
            teacherId,
            students: [
              { _id: s1, fullName: "Writing Only", email: "w@test.com" },
              { _id: s2, fullName: "Mixed Student", email: "m@test.com" },
            ],
          }),
        }),
      }),
    } as never);

    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          {
            _id: assignId,
            classId,
            deadline: new Date("2026-10-21T10:00:00Z"),
          },
        ]),
      }),
    } as never);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            // s1: expired assignment + writing-only practice
            {
              _id: new mongoose.Types.ObjectId(),
              studentId: s1,
              status: "expired",
              assignmentId: assignId,
              submittedAt: new Date("2026-10-20T03:00:00Z"),
              examKind: "mock",
              scores: { overallBand: 6.5 },
            },
            {
              _id: new mongoose.Types.ObjectId(),
              studentId: s1,
              status: "expired",
              submittedAt: new Date("2026-10-20T05:00:00Z"),
              examKind: "practice",
              skills: ["writing"],
              scores: {},
              totalPoints: 1, // legacy writing point must not produce 0%
            },
            // s2: Reading 10/10 + Writing-only practice -> practiceAccuracy must be 100%, not 50%
            {
              _id: new mongoose.Types.ObjectId(),
              studentId: s2,
              status: "expired",
              submittedAt: new Date("2026-10-21T05:00:00Z"),
              examKind: "practice",
              skills: ["reading"],
              scores: { readingRaw: 10 },
              totalPoints: 10,
            },
            {
              _id: new mongoose.Types.ObjectId(),
              studentId: s2,
              status: "submitted",
              submittedAt: new Date("2026-10-21T06:00:00Z"),
              examKind: "practice",
              skills: ["writing"],
              scores: {},
              totalPoints: 0,
            },
          ]),
        }),
      }),
    } as never);

    const report = await getClassWeeklyReport(
      { id: teacherId.toString(), role: "teacher" },
      classId.toString(),
      "2026-10-19"
    );

    expect(report.students[0].assignmentsCompleted).toBe(1);
    expect(report.students[0].practiceAttempts).toBe(1);
    expect(report.students[0].practiceAccuracy).toBeNull();
    expect(report.students[0].mockAverageBand).toBe(6.5);

    expect(report.students[1].practiceAttempts).toBe(2);
    expect(report.students[1].practiceAccuracy).toBe(100);

    const csv = exportWeeklyReportCsv(report);
    expect(csv).toContain("W1");
    expect(csv).toContain("—");
    expect(csv).toContain("100%");
  });
});
