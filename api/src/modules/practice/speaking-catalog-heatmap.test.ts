import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearPresignCache } from "../../config/minio.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { getPracticeCatalog, getPracticeHeatmap } from "./practice.service.js";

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

describe("Practice Catalog & Heatmap Speaking Fixes", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("filters exams with >= 2 distinct speaking parts when skill === 'speaking' and part === -1 (Full đề)", async () => {
    let capturedFilter: Record<string, unknown> | undefined;
    vi.spyOn(ExamModel, "find").mockImplementationOnce((filter: unknown) => {
      capturedFilter = filter as Record<string, unknown>;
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

    await getPracticeCatalog(studentId, { skill: "speaking", part: -1 });

    expect(capturedFilter?.["sections.skill"]).toBe("speaking");
    expect(capturedFilter?.$and).toBeDefined();
    expect(capturedFilter?.$and).toEqual([
      {
        $or: [
          {
            $and: [
              { sections: { $elemMatch: { skill: "speaking", part: 1 } } },
              { sections: { $elemMatch: { skill: "speaking", part: 2 } } },
            ],
          },
          {
            $and: [
              { sections: { $elemMatch: { skill: "speaking", part: 1 } } },
              { sections: { $elemMatch: { skill: "speaking", part: 3 } } },
            ],
          },
          {
            $and: [
              { sections: { $elemMatch: { skill: "speaking", part: 2 } } },
              { sections: { $elemMatch: { skill: "speaking", part: 3 } } },
            ],
          },
        ],
      },
    ]);
  });

  it("populates previewQuestions ONLY for speaking items and never for reading/listening/writing", async () => {
    const speakingId = new mongoose.Types.ObjectId();
    const readingId = new mongoose.Types.ObjectId();

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnValue({
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValue([
          {
            _id: readingId,
            title: "Reading Only",
            durationMinutes: 20,
            kind: "practice",
            sections: [
              {
                skill: "reading",
                part: 1,
                questionGroups: [
                  {
                    groupType: "short_answer",
                    questions: [{ prompt: "Secret reading prompt?", points: 1 }],
                  },
                ],
              },
            ],
          },
          {
            _id: speakingId,
            title: "Speaking Full",
            durationMinutes: 15,
            kind: "practice",
            sections: [
              {
                skill: "speaking",
                part: 1,
                questionGroups: [
                  {
                    groupType: "speaking_part_1",
                    questions: [{ prompt: "What is your hometown like?", points: 0 }],
                  },
                ],
              },
            ],
          },
        ]),
      }),
    } as never);
    vi.spyOn(ExamModel, "countDocuments").mockResolvedValueOnce(2 as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    // Even when query.skill is omitted, reading must NOT expose previewQuestions while speaking does
    const res = await getPracticeCatalog(studentId, {});
    expect("previewQuestions" in res.items[0]).toBe(false);
    expect(res.items[1].previewQuestions).toEqual(["What is your hometown like?"]);
  });

  it("includes speaking count in HeatmapDay and counts speaking-only days toward streak", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-22T08:00:00Z"));
      vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          populate: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValue([
              {
                examKind: "practice",
                skills: ["speaking"],
                status: "submitted",
                submittedAt: new Date("2026-10-21T04:00:00Z"), // 2026-10-21 VN
              },
              {
                examKind: "practice",
                skills: ["speaking"],
                status: "submitted",
                submittedAt: new Date("2026-10-22T04:00:00Z"), // 2026-10-22 VN
              },
              {
                examKind: "mock",
                skills: ["speaking"],
                status: "submitted",
                submittedAt: new Date("2026-10-22T05:00:00Z"), // mock excluded
              },
            ]),
          }),
        }),
      } as never);

      const heatmap = await getPracticeHeatmap(
        { id: studentId, role: "student" },
        { from: "2026-10-20", to: "2026-10-22" }
      );

      expect(heatmap.days[0].speaking).toBe(0);
      expect(heatmap.days[1].speaking).toBe(1);
      expect(heatmap.days[2].speaking).toBe(1);
      expect(heatmap.days[2].attemptsCount).toBe(1);
      expect(heatmap.streak.current).toBe(2);
      expect(heatmap.streak.longest).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
