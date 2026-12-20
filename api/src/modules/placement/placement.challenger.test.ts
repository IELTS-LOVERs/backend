import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getStudentProgress } from "../analytics/analytics.service.js";
import * as studentIntelligence from "../analytics/student-intelligence.js";
import * as attemptRisk from "../anti-cheat/attempt-risk.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { PracticePlanModel } from "../study-plan/practice-plan.model.js";
import { createStudyPlan } from "../study-plan/study-plan.service.js";
import { addDays, toVnDateKey } from "../practice/vn-date.util.js";
import { UserModel } from "../users/user.model.js";
import { PlacementInvitationModel } from "./placement-invitation.model.js";
import { PlacementResultModel } from "./placement-result.model.js";
import { startPlacement, updatePlacementInvitation } from "./placement.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Placement & Study Plan visibility/reopen Challenger", () => {
  it("getStudentProgress masks hidden placement attempt scores when PlacementResult.visibleToStudent === false", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const hiddenPlacementAttemptId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "distinct").mockResolvedValueOnce([] as never); // no hidden assignments
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: studentId,
          role: "student",
          fullName: "Hidden Placement Student",
          email: "hidden@test.com",
          targetBand: 7.0,
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          sort: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockReturnValueOnce({
              lean: vi.fn().mockResolvedValueOnce([
                {
                  _id: hiddenPlacementAttemptId,
                  examId: {
                    _id: examId,
                    title: "Placement Test Secret",
                    kind: "mock",
                    scoringMode: "band",
                    sections: [{ skill: "listening", part: 1 }],
                  },
                  assignmentId: null,
                  examKind: "mock",
                  examPurpose: "placement",
                  scoringMode: "band",
                  startedAt: new Date("2026-12-01T08:00:00Z"),
                  submittedAt: new Date("2026-12-01T09:00:00Z"),
                  scores: {
                    listeningBand: 5.5,
                    readingBand: 6.0,
                    writingBand: 5.0,
                    overallBand: 5.5,
                  },
                },
              ]),
            }),
          }),
        }),
      }),
    } as never);

    vi.spyOn(PlacementResultModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ attemptId: hiddenPlacementAttemptId }]),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { attemptId: hiddenPlacementAttemptId, showScoreAfterSubmit: false },
        ]),
      }),
    } as never);

    vi.spyOn(studentIntelligence, "getStudentIntelligence").mockResolvedValueOnce({
      rollingMockBand: {
        listening: null,
        reading: null,
        writing: null,
        speaking: null,
        overall: null,
        mockAttemptsCount: 0,
        windowSizeUsed: 0,
      },
      baselineBand: null,
      examDate: null,
      daysToExam: null,
      gapToTarget: null,
      targetBand: 7.0,
      deltaFromTarget: null,
      practiceStats: {
        attemptsCount: 0,
        questionsPracticed: 0,
        accuracyPct: null,
        streakDays: 0,
        activeDaysLast7: 0,
      },
      weakestGroupType: null,
      practiceSummary: {
        attemptsCount: 0,
        questionsPracticed: 0,
        accuracyPct: null,
        streakDays: 0,
        activeDaysLast7: 0,
        listeningAccuracyPct: null,
        readingAccuracyPct: null,
      },
      groupTypeMatrix: [],
      speakingEvaluationsCount: 0,
      speakingEvaluations: [],
      writingCriteriaAvg: null,
      pacingStats: null,
    } as never);

    const progress = await getStudentProgress(
      { id: studentId.toString(), role: "student" },
      {}
    );

    expect(progress.points).toHaveLength(1);
    expect(progress.points[0].showScore).toBe(false);
    expect(progress.points[0].listening).toBeNull();
    expect(progress.points[0].reading).toBeNull();
    expect(progress.points[0].writing).toBeNull();
    expect(progress.points[0].overall).toBeNull();
    expect(progress.latest.overall).toBeNull();
  });

  it("createStudyPlan does NOT leak hidden PlacementResult groupType accuracies via getStudentIntelligence", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const hiddenAttemptId = new mongoose.Types.ObjectId();
    const examDateStr = addDays(toVnDateKey(new Date()), 21);

    vi.spyOn(AttemptModel, "distinct").mockResolvedValue([] as never);
    // Simulate real AttemptModel.aggregate returning mastery ONLY if hidden placement attempts were not excluded
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce((pipeline: unknown) => {
      const matchStage = (pipeline as Array<{ $match?: Record<string, unknown> }>)[0]?.$match;
      const excludedIds = (
        (matchStage?._id as { $nin?: mongoose.Types.ObjectId[] } | undefined)?.$nin ?? []
      ).map(String);
      const isHiddenExcluded = excludedIds.includes(hiddenAttemptId.toString());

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
          mastery: isHiddenExcluded
            ? []
            : [
                {
                  skill: "reading",
                  groupType: "matching_headings",
                  totalQuestions: 10,
                  correctCount: 3,
                  wrongCount: 7,
                  blankCount: 0,
                  recent: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0],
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

    vi.spyOn(PlacementResultModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ attemptId: hiddenAttemptId }]),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(null),
      }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([]),
        }),
      }),
    } as never);
    vi.spyOn(PracticePlanModel, "updateMany").mockResolvedValueOnce({ modifiedCount: 0 } as never);
    vi.spyOn(PracticePlanModel, "create").mockImplementationOnce(async (doc: unknown) => ({
      ...(doc as Record<string, unknown>),
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }) as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const { plan } = await createStudyPlan(studentId.toString(), {
      targetBand: 7.5,
      examDate: examDateStr,
      weeklyHours: 8,
      preferredDays: [1, 3, 5],
      focusSkills: [],
    });

    // Hidden placement's 30% accuracy must NOT appear in generated plan reasons
    expect(JSON.stringify(plan.weeks)).not.toContain("30%");
    expect(plan.baseline.placementResultId).toBeNull();
  });

  it("reopening an in_progress PlacementInvitation closes stale in_progress Attempt so student gets a fresh attempt instead of 409 PLACEMENT_ALREADY_COMPLETED", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const invId = new mongoose.Types.ObjectId();
    const staleAttemptId = new mongoose.Types.ObjectId();
    const freshAttemptId = new mongoose.Types.ObjectId();

    const invDoc = {
      _id: invId,
      studentId,
      examId,
      assignedBy: teacherId,
      status: "in_progress" as string,
      attemptId: staleAttemptId as mongoose.Types.ObjectId | undefined,
      intakeCompletedAt: new Date("2026-12-01T08:00:00Z") as Date | undefined,
      showScoreAfterSubmit: true,
      createdAt: new Date("2026-12-01T07:00:00Z"),
      updatedAt: new Date("2026-12-01T08:00:00Z"),
      save: vi.fn().mockResolvedValue(undefined),
    };

    const staleAttempt = {
      _id: staleAttemptId,
      studentId,
      examId,
      status: "in_progress",
      startedAt: new Date("2026-12-01T08:00:00Z"),
      expiresAt: new Date("2026-12-01T09:00:00Z"), // already expired in the past
    };

    vi.spyOn(PlacementInvitationModel, "findById").mockResolvedValueOnce(invDoc as never);
    vi.spyOn(PlacementInvitationModel, "exists").mockResolvedValueOnce(null as never);
    const closeAttemptUpdate = (_filter: unknown, update: { $set?: { status?: string } }) => {
      if (update?.$set?.status) staleAttempt.status = update.$set.status;
      return Promise.resolve({ modifiedCount: 1 });
    };
    vi.spyOn(AttemptModel, "updateOne").mockImplementation(closeAttemptUpdate as never);
    vi.spyOn(AttemptModel, "updateMany").mockImplementation(closeAttemptUpdate as never);

    await updatePlacementInvitation(
      invId.toString(),
      { id: teacherId.toString(), role: "teacher" },
      { action: "reopen" }
    );

    expect(invDoc.status).toBe("assigned");

    // Now student calls startPlacement -> should NOT fail with 409 PLACEMENT_ALREADY_COMPLETED or resume staleAttempt
    vi.spyOn(PlacementInvitationModel, "findOne").mockResolvedValue(invDoc as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({ modifiedCount: 1 } as never);
    vi.spyOn(PlacementInvitationModel, "updateOne").mockImplementation(async (_filter, update) => {
      const set = update as { $set?: { intakeCompletedAt?: Date } };
      if (set.$set?.intakeCompletedAt) invDoc.intakeCompletedAt = set.$set.intakeCompletedAt;
      return { modifiedCount: 1 } as never;
    });
    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "mock",
      purpose: "placement",
      scoringMode: "band",
      durationMinutes: 60,
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: examId,
        title: "Placement Exam",
        kind: "mock",
        purpose: "placement",
        scoringMode: "band",
        durationMinutes: 60,
        contentRevision: 0,
        sections: [],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: examId,
        title: "Placement Exam",
        kind: "mock",
        purpose: "placement",
        scoringMode: "band",
        durationMinutes: 60,
        contentRevision: 0,
        sections: [],
      }),
    } as never);
    vi.spyOn(AttemptModel, "findOne").mockImplementation(((q: { status?: string }) => {
      if (q.status === "in_progress" && staleAttempt.status === "in_progress") {
        return Promise.resolve(staleAttempt) as never;
      }
      return Promise.resolve(null) as never;
    }) as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...staleAttempt, isSubmitting: true } as never)
      .mockResolvedValueOnce({ ...staleAttempt, status: "expired", isSubmitting: false } as never);
    vi.spyOn(ExamModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValue({ modifiedCount: 1 } as never);
    vi.spyOn(UserModel, "findById").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({ _id: studentId, milestoneTests: [] }),
      }),
    } as never);
    vi.spyOn(attemptRisk, "refreshAttemptRiskScore").mockResolvedValue(undefined as never);
    vi.spyOn(PlacementResultModel, "findOneAndUpdate").mockResolvedValue({} as never);
    vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
      _id: freshAttemptId,
      examId,
      studentId,
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60_000),
      status: "in_progress",
      examKind: "mock",
      examPurpose: "placement",
    } as never);

    const started = await startPlacement(studentId.toString(), {
      fullName: "Nguyen Van A",
      classLevelLabel: "11A1",
      phone: "0901111111",
      parentPhone: "0902222222",
      targetBand: 6.5,
      examDate: "2027-06-15",
    });

    expect(started.attemptId).toBe(freshAttemptId.toString());
  });
});
