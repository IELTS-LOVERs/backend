import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearPresignCache } from "../../config/minio.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import * as practiceController from "./practice.controller.js";
import { getPracticeCatalog, getPracticeTopics } from "./practice.service.js";
import { CatalogQuerySchema, TopicsQuerySchema } from "./practice.validation.js";

beforeEach(() => {
  vi.restoreAllMocks();
  clearPresignCache();
  vi.spyOn(WritingReviewModel, "find").mockReturnValue({
    select: vi.fn().mockReturnThis(),
    lean: vi.fn().mockResolvedValue([]),
  } as never);
  vi.spyOn(CollectionModel, "find").mockReturnValue({
    select: vi.fn().mockResolvedValue([]),
  } as never);
});

function mockCatalogFind(exams: unknown[]) {
  let capturedFilter: Record<string, unknown> | undefined;
  let capturedSort: Record<string, unknown> | undefined;
  let capturedSelect = "";

  vi.spyOn(ExamModel, "find").mockImplementationOnce((filter: unknown) => {
    capturedFilter = filter as Record<string, unknown>;
    return {
      select: vi.fn().mockImplementation((sel: string) => {
        capturedSelect = sel;
        return {
          sort: vi.fn().mockImplementation((sortSpec: Record<string, unknown>) => {
            capturedSort = sortSpec;
            return {
              skip: vi.fn().mockReturnValueOnce({
                limit: vi.fn().mockReturnValueOnce({
                  lean: vi.fn().mockResolvedValueOnce(exams),
                }),
              }),
            };
          }),
        };
      }),
    } as never;
  });
  vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(exams.length as never);
  vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
    select: vi.fn().mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([]),
    }),
  } as never);

  return {
    getFilter: () => capturedFilter,
    getSort: () => capturedSort,
    getSelect: () => capturedSelect,
  };
}

describe("CatalogQuerySchema & TopicsQuerySchema (BE-4A)", () => {
  it("accepts skill='speaking', part=-1, topic, and all sort values including newest & popular", () => {
    const parsed = CatalogQuerySchema.safeParse({
      query: {
        skill: "speaking",
        part: "-1",
        topic: "  Climate   Change ",
        sort: "popular",
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.query.skill).toBe("speaking");
      expect(parsed.data.query.part).toBe(-1);
      expect(parsed.data.query.topic).toBe("Climate   Change");
      expect(parsed.data.query.sort).toBe("popular");
    }

    for (const sort of [
      "curriculum",
      "group",
      "date_desc",
      "date_asc",
      "title_asc",
      "title_desc",
      "newest",
      "popular",
    ]) {
      expect(CatalogQuerySchema.safeParse({ query: { sort } }).success).toBe(true);
    }

    expect(CatalogQuerySchema.safeParse({ query: { part: "0" } }).success).toBe(false);
    expect(CatalogQuerySchema.safeParse({ query: { part: "5" } }).success).toBe(false);
  });

  it("parses questionTypes CSV <= 10 tokens and rejects invalid tokens or > 10 tokens", () => {
    const valid = CatalogQuerySchema.safeParse({
      query: { questionTypes: "matching_headings, short_answer , opinion, rare" },
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.query.questionTypes).toEqual([
        "matching_headings",
        "short_answer",
        "opinion",
        "rare",
      ]);
    }

    expect(
      CatalogQuerySchema.safeParse({
        query: { questionTypes: "matching_headings,invalid_type" },
      }).success
    ).toBe(false);

    const eleven = Array.from({ length: 11 }, () => "short_answer").join(",");
    expect(CatalogQuerySchema.safeParse({ query: { questionTypes: eleven } }).success).toBe(false);
  });

  it("validates TopicsQuerySchema skill param", () => {
    expect(TopicsQuerySchema.safeParse({ query: {} }).success).toBe(true);
    expect(TopicsQuerySchema.safeParse({ query: { skill: "speaking" } }).success).toBe(true);
    expect(TopicsQuerySchema.safeParse({ query: { skill: "unknown" } }).success).toBe(false);
  });
});

describe("getPracticeCatalog multi-filters, sort, stats, and speaking previewQuestions", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("does not add part filter when part === -1", async () => {
    const spy = mockCatalogFind([]);
    await getPracticeCatalog(studentId, { skill: "reading", part: -1 });

    const filter = spy.getFilter();
    expect(filter?.["sections.skill"]).toBe("reading");
    expect(filter?.$and).toBeUndefined();
  });

  it("filters questionTypes using sections.questionGroups $or across groupType and config.writingTaskType", async () => {
    const spy = mockCatalogFind([]);
    await getPracticeCatalog(studentId, {
      questionTypes: ["matching_headings", "opinion", "rare"],
    });

    const filter = spy.getFilter();
    expect(filter?.$or).toEqual([{ kind: "practice" }, { type: "practice" }]);
    expect(filter?.$and).toEqual([
      {
        $or: [
          { "sections.questionGroups.groupType": "matching_headings" },
          { "sections.questionGroups.config.writingTaskType": "opinion" },
          { "sections.questionGroups.config.writingTaskType": "rare" },
        ],
      },
    ]);
  });

  it("filters normalized topicTags and sorts by newest and popular", async () => {
    const spyNewest = mockCatalogFind([]);
    await getPracticeCatalog(studentId, { topic: "  Climate   Change ", sort: "newest" });
    expect(spyNewest.getFilter()?.topicTags).toBe("climate change");
    expect(spyNewest.getSort()).toEqual({ createdAt: -1 });

    const spyPopular = mockCatalogFind([]);
    await getPracticeCatalog(studentId, { sort: "popular" });
    expect(spyPopular.getSort()).toEqual({ "stats.submittedAttemptCount": -1, createdAt: -1 });
  });

  it("returns totalAttempts, topicTags, and previewQuestions ONLY when skill === 'speaking'", async () => {
    const readingId = new mongoose.Types.ObjectId();
    mockCatalogFind([
      {
        _id: readingId,
        title: "Reading Exam",
        durationMinutes: 20,
        kind: "practice",
        stats: { submittedAttemptCount: 42 },
        topicTags: ["environment"],
        sections: [
          {
            skill: "reading",
            part: 1,
            questionGroups: [
              {
                groupType: "short_answer",
                questions: [{ prompt: "Should NOT appear in non-speaking preview", points: 1 }],
              },
            ],
          },
        ],
      },
    ]);

    const readingRes = await getPracticeCatalog(studentId, { skill: "reading" });
    expect(readingRes.items[0].totalAttempts).toBe(42);
    expect(readingRes.items[0].topicTags).toEqual(["environment"]);
    expect("previewQuestions" in readingRes.items[0]).toBe(false);

    const speakingId = new mongoose.Types.ObjectId();
    const longPrompt = "A".repeat(200);
    mockCatalogFind([
      {
        _id: speakingId,
        title: "Speaking Part 1-2",
        durationMinutes: 15,
        kind: "practice",
        sections: [
          {
            skill: "speaking",
            part: 1,
            questionGroups: [
              {
                groupType: "speaking_part_1",
                questions: [
                  { prompt: "Do you work or study?", points: 0 },
                  { prompt: longPrompt, points: 0 },
                ],
              },
            ],
          },
          {
            skill: "speaking",
            part: 2,
            questionGroups: [
              {
                groupType: "speaking_part_2",
                config: { cueCard: "Describe a memorable journey" },
                questions: [],
              },
            ],
          },
          {
            skill: "speaking",
            part: 3,
            questionGroups: [
              {
                groupType: "speaking_part_3",
                questions: [{ prompt: "Fourth question should be capped at 3", points: 0 }],
              },
            ],
          },
        ],
      },
    ]);

    const speakingRes = await getPracticeCatalog(studentId, { skill: "speaking" });
    expect(speakingRes.items[0].totalAttempts).toBe(0);
    expect(speakingRes.items[0].topicTags).toEqual([]);
    expect(speakingRes.items[0].previewQuestions).toHaveLength(3);
    expect(speakingRes.items[0].previewQuestions?.[0]).toBe("Do you work or study?");
    expect(speakingRes.items[0].previewQuestions?.[1].length).toBe(160);
    expect(speakingRes.items[0].previewQuestions?.[2]).toBe("Describe a memorable journey");
  });
});

describe("getPracticeTopics & controller", () => {
  it("aggregates top 50 published practice topicTags optionally filtered by skill", async () => {
    const aggSpy = vi.spyOn(ExamModel, "aggregate").mockResolvedValueOnce([
      { _id: "environment", count: 12 },
      { _id: "education", count: 7 },
    ] as never);

    const result = await getPracticeTopics({ skill: "writing" });

    expect(aggSpy).toHaveBeenCalledTimes(1);
    const pipeline = aggSpy.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(pipeline[0]).toEqual({
      $match: {
        $or: [{ kind: "practice" }, { type: "practice" }],
        status: "published",
        purpose: { $ne: "placement" },
        topicTags: { $exists: true, $ne: [] },
        "sections.skill": "writing",
      },
    });
    expect(result).toEqual({
      items: [
        { tag: "environment", count: 12 },
        { tag: "education", count: 7 },
      ],
    });
  });

  it("practiceController.getTopics returns topics response", async () => {
    vi.spyOn(ExamModel, "aggregate").mockResolvedValueOnce([
      { _id: "technology", count: 4 },
    ] as never);

    const jsonMock = vi.fn();
    const statusMock = vi.fn().mockReturnValue({ json: jsonMock });
    const req = {
      user: { id: "u1", role: "student" },
      query: {},
    } as never;
    const res = { status: statusMock } as never;

    await practiceController.getTopics(req, res);
    expect(statusMock).toHaveBeenCalledWith(200);
    expect(jsonMock).toHaveBeenCalledWith({
      success: true,
      data: { items: [{ tag: "technology", count: 4 }] },
    });
  });
});
