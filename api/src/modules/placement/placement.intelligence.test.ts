import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getStudentIntelligence } from "../analytics/student-intelligence.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { PlacementInvitationModel } from "./placement-invitation.model.js";
import { PlacementResultModel } from "./placement-result.model.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("student-intelligence Placement isolation", () => {
  it("projects exam.purpose, computes isPlacement, excludes placement from scored/baseline/counts, and keeps placement in mastery", async () => {
    const studentId = new mongoose.Types.ObjectId();

    let capturedPipeline: Array<Record<string, unknown>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce((pipeline: unknown) => {
      capturedPipeline = pipeline as Array<Record<string, unknown>>;
      // Simulate facet output reflecting:
      // 1 standard mock (listeningBand: 7.0) + 1 placement mock (listeningBand: 4.0)
      // where placement is excluded from listening/baseline/counts, but kept in mastery.
      return Promise.resolve([
        {
          listening: [
            {
              scores: { listeningBand: 7.0 },
              submittedAt: new Date("2026-12-01T10:00:00Z"),
            },
          ],
          reading: [],
          writing: [],
          overall: [],
          baseline: [
            {
              scores: { listeningBand: 7.0 },
              submittedAt: new Date("2026-12-01T10:00:00Z"),
            },
          ],
          counts: [{ count: 1 }],
          summary: [],
          practiceDays: [],
          mastery: [
            {
              skill: "listening",
              groupType: "form_completion",
              totalQuestions: 10,
              correctCount: 5,
              wrongCount: 5,
              blankCount: 0,
              recent: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            },
          ],
          skillAccuracy: [],
          pacing: [],
        },
      ]) as never;
    });
    vi.spyOn(WritingReviewModel, "aggregate").mockResolvedValueOnce([] as never);
    vi.spyOn(SpeakingEvaluationModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        limit: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([]),
        }),
      }),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "countDocuments").mockResolvedValueOnce(0 as never);

    const intel = await getStudentIntelligence(studentId.toString(), [], 7.5);

    // 1. Verify $lookup projects purpose: 1
    const lookupStage = capturedPipeline.find((stage) => "$lookup" in stage) as
      | { $lookup: { pipeline?: Array<Record<string, unknown>> } }
      | undefined;
    const examProject = lookupStage?.$lookup?.pipeline?.[0]?.$project as
      | Record<string, unknown>
      | undefined;
    expect(examProject?.purpose).toBe(1);

    // 2. Verify $set computes isPlacement using examPurpose or examMeta.purpose
    const setStage = capturedPipeline.find((stage) => "$set" in stage) as
      | { $set: Record<string, unknown> }
      | undefined;
    expect(setStage?.$set?.isPlacement).toBeDefined();
    expect(JSON.stringify(setStage?.$set?.isPlacement)).toContain("examPurpose");
    expect(JSON.stringify(setStage?.$set?.isPlacement)).toContain("examMeta.purpose");
    expect(JSON.stringify(setStage?.$set?.isPlacement)).toContain("placement");

    // 3. Verify $facet excludes isPlacement from listening/reading/writing/overall/baseline/counts,
    //    while mastery does NOT filter out isPlacement.
    const facetStage = capturedPipeline.find((stage) => "$facet" in stage) as
      | { $facet: Record<string, Array<Record<string, unknown>>> }
      | undefined;
    expect(facetStage).toBeDefined();
    for (const key of ["listening", "reading", "writing", "overall", "baseline", "counts"]) {
      const firstMatch = facetStage!.$facet[key]?.[0]?.$match as
        | Record<string, unknown>
        | undefined;
      expect(firstMatch?.isPractice).toBe(false);
      expect(firstMatch?.isPlacement).toEqual({ $ne: true });
    }
    expect(JSON.stringify(facetStage!.$facet.mastery)).not.toContain("isPlacement");

    // 4. Verify returned metrics reflect isolation
    expect(intel.rollingMockBand.listening).toBe(7.0);
    expect(intel.rollingMockBand.mockAttemptsCount).toBe(1);
    expect(intel.baselineBand?.listening).toBe(7.0);
    expect(intel.groupTypeMatrix).toHaveLength(1);
    expect(intel.groupTypeMatrix[0]).toMatchObject({
      skill: "listening",
      groupType: "form_completion",
      accuracyPct: 50,
    });
  });

  it("excludes hidden placement attemptIds from AttemptModel.aggregate $match and SpeakingEvaluationModel filter when excludeHiddenPlacement is true", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const hiddenAttemptId = new mongoose.Types.ObjectId();

    vi.spyOn(PlacementResultModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ attemptId: hiddenAttemptId }]),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    let capturedPipeline: Array<Record<string, unknown>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce((pipeline: unknown) => {
      capturedPipeline = pipeline as Array<Record<string, unknown>>;
      return Promise.resolve([
        {
          listening: [],
          reading: [],
          writing: [],
          overall: [],
          baseline: [],
          counts: [{ count: 0 }],
          summary: [],
          practiceDays: [],
          mastery: [],
          skillAccuracy: [],
          pacing: [],
        },
      ]) as never;
    });
    vi.spyOn(WritingReviewModel, "aggregate").mockResolvedValueOnce([] as never);

    let capturedSpeakingFilter: Record<string, unknown> | undefined;
    vi.spyOn(SpeakingEvaluationModel, "find").mockImplementationOnce((f: unknown) => {
      capturedSpeakingFilter = f as Record<string, unknown>;
      return {
        sort: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([]),
          }),
        }),
      } as never;
    });
    vi.spyOn(SpeakingEvaluationModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await getStudentIntelligence(studentId.toString(), [], 7.5, undefined, {
      excludeHiddenPlacement: true,
    });

    const matchStage = capturedPipeline[0]?.$match as Record<string, unknown> | undefined;
    expect((matchStage?._id as { $nin?: mongoose.Types.ObjectId[] })?.$nin?.map(String)).toContain(
      hiddenAttemptId.toString()
    );
    expect(
      (capturedSpeakingFilter?.attemptId as { $nin?: mongoose.Types.ObjectId[] })?.$nin?.map(
        String
      )
    ).toContain(hiddenAttemptId.toString());
  });
});
