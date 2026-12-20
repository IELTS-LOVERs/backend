import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { calculateBandScore } from "../../config/constants.js";
import { signAccessToken } from "../auth/auth.service.js";
import { finalizeAttempt } from "../attempts/attempt-lifecycle.service.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { getClassDetail } from "../classes/class.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import { gradeWriting } from "../grading/grading.service.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { UserModel, type IMilestoneTestEntry, type IUser } from "../users/user.model.js";
import { PlacementInvitationModel } from "./placement-invitation.model.js";
import { PlacementResultModel } from "./placement-result.model.js";
import { placementRoutes, teacherPlacementRoutes } from "./placement.routes.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/placement", placementRoutes);
  testApp.use("/api/teacher/placement", teacherPlacementRoutes);
  testApp.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = testApp.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  invalidateAuthUserCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

describe("Placement 6-field intake, milestoneTests['entrance'] sync & Class tracking", () => {
  it("POST /api/placement/start saves 6-field intake to User, sets intakeCompletedAt, and starts placement attempt", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const invId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const sessionId = "sess-intake";

    const student = {
      _id: studentId,
      email: "student@test.com",
      fullName: "Old Name",
      role: "student",
      status: "active",
      tokenVersion: 0,
      activeSessionId: sessionId,
    } as unknown as IUser;
    const token = signAccessToken(student, sessionId);

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);

    vi.spyOn(PlacementInvitationModel, "findOne")
      // 1st call in startPlacement
      .mockResolvedValueOnce({
        _id: invId,
        studentId,
        examId,
        status: "assigned",
      } as never)
      // 2nd call inside startAttempt
      .mockResolvedValueOnce({
        _id: invId,
        studentId,
        examId,
        status: "assigned",
        intakeCompletedAt: new Date(),
      } as never);

    const userUpdateSpy = vi
      .spyOn(UserModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    const invUpdateSpy = vi
      .spyOn(PlacementInvitationModel, "updateOne")
      .mockResolvedValue({ modifiedCount: 1 } as never);

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      status: "published",
      kind: "mock",
      purpose: "placement",
      scoringMode: "band",
      durationMinutes: 90,
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: examId,
        title: "Placement L+R+W",
        kind: "mock",
        purpose: "placement",
        scoringMode: "band",
        durationMinutes: 90,
        contentRevision: 0,
        sections: [],
      }),
    } as never);
    vi.spyOn(AttemptModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "create").mockResolvedValueOnce({
      _id: attemptId,
      examId,
      studentId,
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 90 * 60_000),
      status: "in_progress",
      examKind: "mock",
      examPurpose: "placement",
    } as never);

    const res = await fetch(`${baseUrl}/api/placement/start`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fullName: "Trần Minh Anh",
        classLevelLabel: "11A2",
        phone: "0901234567",
        parentPhone: "0987654321",
        targetBand: 7.0,
        examDate: "2027-08-20",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { attemptId: string };
    };
    expect(body.data.attemptId).toBe(attemptId.toString());

    expect(userUpdateSpy).toHaveBeenCalledWith(
      { _id: studentId },
      {
        $set: expect.objectContaining({
          fullName: "Trần Minh Anh",
          classLevelLabel: "11A2",
          phone: "0901234567",
          parentPhone: "0987654321",
          targetBand: 7.0,
          examDate: new Date("2027-08-20T00:00:00.000Z"),
        }),
      }
    );
    expect(invUpdateSpy).toHaveBeenCalledWith(
      { _id: invId },
      { $set: { intakeCompletedAt: expect.any(Date) } }
    );
    expect(invUpdateSpy).toHaveBeenCalledWith(
      { _id: invId, status: { $in: ["assigned", "in_progress"] } },
      { $set: { status: "in_progress", attemptId } }
    );
  });

  it("finalizeAttempt on placement exam calculates proportional estimatedBands, creates PlacementResult, upserts milestoneTests['entrance'] L/R preserving existing speaking, and marks invitation completed", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const teacherId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const invId = new mongoose.Types.ObjectId();
    const submittedAt = new Date("2026-12-07T10:00:00.000Z");

    // Build shortened 20-question Listening (15/20 correct -> 30/40 -> band 7.0, isEstimate: true)
    // + 20-question Reading (10/20 correct -> 20/40 -> band 5.5, isEstimate: true)
    // + 1 Writing question
    const lQuestions = Array.from({ length: 20 }, (_, i) => ({
      _id: new mongoose.Types.ObjectId(),
      questionNumber: i + 1,
      prompt: `L${i + 1}`,
      acceptedAnswers: ["ans"],
      points: 1,
    }));
    const rQuestions = Array.from({ length: 20 }, (_, i) => ({
      _id: new mongoose.Types.ObjectId(),
      questionNumber: 21 + i,
      prompt: `R${i + 1}`,
      acceptedAnswers: ["ans"],
      points: 1,
    }));
    const wQuestionId = new mongoose.Types.ObjectId();

    const populatedExam = {
      _id: examId,
      title: "Placement Short L+R+W",
      kind: "mock",
      purpose: "placement",
      scoringMode: "band",
      durationMinutes: 90,
      sections: [
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "listening",
          part: 1,
          title: "L1",
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "form_completion",
              instructions: "Fill",
              config: {},
              questions: lQuestions.slice(0, 10),
            },
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "multiple_choice_single",
              instructions: "Choose",
              config: {},
              questions: lQuestions.slice(10, 20),
            },
          ],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "reading",
          part: 1,
          title: "R1",
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "matching_headings",
              instructions: "Match",
              config: {},
              questions: rQuestions.slice(0, 10),
            },
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "true_false_not_given",
              instructions: "TFNG",
              config: {},
              questions: rQuestions.slice(10, 20),
            },
          ],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          skill: "writing",
          part: 2,
          title: "Task 2",
          questionGroups: [
            {
              _id: new mongoose.Types.ObjectId(),
              groupType: "writing_task_2",
              instructions: "Write",
              config: { minWords: 250 },
              questions: [
                {
                  _id: wQuestionId,
                  questionNumber: 1,
                  prompt: "Essay prompt",
                  acceptedAnswers: [],
                  points: 1,
                },
              ],
            },
          ],
        },
      ],
    };

    const answers = [
      // Listening: 10/10 form_completion + 5/10 multiple_choice_single = 15/20
      ...lQuestions.slice(0, 15).map((q) => ({
        questionId: q._id,
        value: "ans",
        savedAt: submittedAt,
      })),
      ...lQuestions.slice(15, 20).map((q) => ({
        questionId: q._id,
        value: "wrong",
        savedAt: submittedAt,
      })),
      // Reading: 2/10 matching_headings + 8/10 true_false_not_given = 10/20
      ...rQuestions.slice(0, 2).map((q) => ({
        questionId: q._id,
        value: "ans",
        savedAt: submittedAt,
      })),
      ...rQuestions.slice(2, 10).map((q) => ({
        questionId: q._id,
        value: "wrong",
        savedAt: submittedAt,
      })),
      ...rQuestions.slice(10, 18).map((q) => ({
        questionId: q._id,
        value: "ans",
        savedAt: submittedAt,
      })),
      ...rQuestions.slice(18, 20).map((q) => ({
        questionId: q._id,
        value: "wrong",
        savedAt: submittedAt,
      })),
      {
        questionId: wQuestionId,
        value: "My essay response...",
        savedAt: submittedAt,
      },
    ];

    const attemptDoc = {
      _id: attemptId,
      examId,
      studentId,
      status: "in_progress",
      examKind: "mock",
      examPurpose: "placement",
      scoringMode: "band",
      startedAt: new Date(submittedAt.getTime() - 40 * 60_000),
      expiresAt: new Date(submittedAt.getTime() + 50 * 60_000),
      answers,
      scores: {},
    } as unknown as IAttempt;

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(populatedExam),
    } as never);
    vi.spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...attemptDoc, isSubmitting: true } as never)
      .mockResolvedValueOnce({
        ...attemptDoc,
        status: "submitted",
        submittedAt,
        isSubmitting: false,
      } as never);
    vi.spyOn(ExamModel, "updateOne").mockResolvedValueOnce({} as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);

    vi.spyOn(PlacementInvitationModel, "findOne").mockResolvedValueOnce({
      _id: invId,
      studentId,
      examId,
      status: "in_progress",
      showScoreAfterSubmit: true,
    } as never);

    let savedPlacementResult: Record<string, unknown> | undefined;
    vi.spyOn(PlacementResultModel, "findOneAndUpdate").mockImplementationOnce(
      ((_filter: unknown, update: { $set?: Record<string, unknown> }) => {
        savedPlacementResult = update.$set;
        return Promise.resolve({
          _id: new mongoose.Types.ObjectId(),
          ...update.$set,
        });
      }) as never
    );

    // Existing User already has speaking: 6.0 in milestoneTests["entrance"]!
    const storedMilestones: IMilestoneTestEntry[] = [
      {
        milestoneKey: "entrance",
        speaking: 6.0,
        notes: "Direct speaking test",
      },
      {
        milestoneKey: "midterm_1",
        listening: 7.0,
      },
    ];

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: studentId,
          milestoneTests: storedMilestones,
        }),
      }),
    } as never);

    let updatedMilestones: IMilestoneTestEntry[] | undefined;
    vi.spyOn(UserModel, "updateOne").mockImplementationOnce(((_filter: unknown, update: { $set?: { milestoneTests?: IMilestoneTestEntry[] } }) => {
      updatedMilestones = update.$set?.milestoneTests;
      return Promise.resolve({ modifiedCount: 1 });
    }) as never);

    const invCompleteSpy = vi
      .spyOn(PlacementInvitationModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    await finalizeAttempt(attemptDoc, submittedAt);

    // Check proportional band estimation: 15/20 -> 30/40 (L), 10/20 -> 20/40 (R)
    const expectedLBand = calculateBandScore(30, "listening"); // 7.0
    const expectedRBand = calculateBandScore(20, "reading"); // 5.5
    expect(savedPlacementResult).toBeDefined();
    expect(savedPlacementResult?.estimatedBands).toEqual({
      listening: { band: expectedLBand, isEstimate: true },
      reading: { band: expectedRBand, isEstimate: true },
    });
    expect(savedPlacementResult?.weakGroupTypes).toContain("matching_headings");
    expect(savedPlacementResult?.weakGroupTypes).toContain("multiple_choice_single");
    expect(savedPlacementResult?.visibleToStudent).toBe(true);

    // Check milestoneTests["entrance"] preserves speaking: 6.0 and other milestones
    const entrance = updatedMilestones?.find((m) => m.milestoneKey === "entrance");
    expect(entrance).toMatchObject({
      milestoneKey: "entrance",
      testDate: submittedAt,
      listening: expectedLBand,
      reading: expectedRBand,
      speaking: 6.0,
      notes: "Direct speaking test",
    });
    expect(updatedMilestones?.find((m) => m.milestoneKey === "midterm_1")).toBeDefined();

    // Check invitation status -> completed
    expect(invCompleteSpy).toHaveBeenCalledWith(
      { _id: invId, status: { $in: ["assigned", "in_progress", "completed"] } },
      { $set: { status: "completed", attemptId } }
    );

    // Now teacher grades Writing (6.5) via gradeWriting -> updates entrance.writing without wiping L/R/S
    const placedAttemptForGrading = {
      _id: attemptId,
      examId: {
        _id: examId,
        createdBy: teacherId,
        kind: "mock",
        purpose: "placement",
        scoringMode: "band",
        durationMinutes: 90,
      },
      studentId,
      status: "submitted",
      submittedAt,
      examKind: "mock",
      examPurpose: "placement",
      scores: {
        listeningBand: 5.0,
        readingBand: 4.0,
      },
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(placedAttemptForGrading),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      attemptId,
      overallWritingScore: 6.5,
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: studentId,
          milestoneTests: updatedMilestones,
        }),
      }),
    } as never);

    let milestonesAfterWriting: IMilestoneTestEntry[] | undefined;
    vi.spyOn(UserModel, "updateOne").mockImplementationOnce(((_filter: unknown, update: { $set?: { milestoneTests?: IMilestoneTestEntry[] } }) => {
      milestonesAfterWriting = update.$set?.milestoneTests;
      return Promise.resolve({ modifiedCount: 1 });
    }) as never);
    const resultUpdateSpy = vi
      .spyOn(PlacementResultModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([] as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(AssignmentModelPlaceholder(), "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    await gradeWriting(
      {
        attemptId: attemptId.toString(),
        task2: { score: 6.5, comment: "Good structure" },
      },
      teacherId.toString(),
      "teacher",
      "full"
    );

    const entranceAfterWriting = milestonesAfterWriting?.find(
      (m) => m.milestoneKey === "entrance"
    );
    expect(entranceAfterWriting).toMatchObject({
      milestoneKey: "entrance",
      testDate: submittedAt,
      listening: expectedLBand,
      reading: expectedRBand,
      writing: 6.5,
      speaking: 6.0,
    });
    expect(resultUpdateSpy).toHaveBeenCalledWith(
      { attemptId },
      {
        $set: {
          "estimatedBands.writing": 6.5,
          syncedToEntranceMilestoneAt: expect.any(Date),
        },
      }
    );

    // Finally verify getClassDetail returns the synced tracking fields + milestoneTests["entrance"]
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          _id: classId,
          name: "IELTS K12",
          code: "K12ABC",
          teacherId: { _id: teacherId, fullName: "Teacher A" },
          students: [
            {
              _id: studentId,
              email: "student@test.com",
              fullName: "Trần Minh Anh",
              classLevelLabel: "11A2",
              parentPhone: "0987654321",
              targetBand: 7.0,
              examDate: new Date("2027-08-20T00:00:00Z"),
              milestoneTests: milestonesAfterWriting,
            },
          ],
        }),
      }),
    } as never);

    const classDetail = await getClassDetail(
      classId.toString(),
      teacherId.toString(),
      "teacher",
      "full"
    );
    expect(classDetail.students[0]).toMatchObject({
      fullName: "Trần Minh Anh",
      classLevelLabel: "11A2",
      parentPhone: "0987654321",
      targetBand: 7.0,
      milestoneTests: expect.arrayContaining([
        expect.objectContaining({
          milestoneKey: "entrance",
          listening: expectedLBand,
          reading: expectedRBand,
          writing: 6.5,
          speaking: 6.0,
        }),
        expect.objectContaining({
          milestoneKey: "midterm_1",
          listening: 7.0,
        }),
      ]),
    });
  });
});

// Lazy import helper for AssignmentModel inside test
import { AssignmentModel } from "../assignments/assignment.model.js";
function AssignmentModelPlaceholder() {
  return AssignmentModel;
}
