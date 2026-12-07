import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import * as studentAccess from "../../common/utils/student-access.js";
import { signAccessToken } from "../auth/auth.service.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import * as studentIntelligence from "../analytics/student-intelligence.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { PlacementInvitationModel } from "../placement/placement-invitation.model.js";
import { PlacementResultModel } from "../placement/placement-result.model.js";
import { getAttemptResult, getAttemptReview } from "../attempts/attempt-reporting.service.js";
import { addDays, toVnDateKey } from "../practice/vn-date.util.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { PracticePlanModel } from "./practice-plan.model.js";
import { studentStudyPlanRoutes, studyPlanRoutes } from "./study-plan.routes.js";

let server: Server;
let baseUrl: string;

function makeAuthUser(overrides: Partial<IUser> & { role: IUser["role"] }): {
  user: IUser;
  token: string;
} {
  const id = overrides._id ?? new mongoose.Types.ObjectId();
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: overrides.email ?? `${overrides.role}@test.com`,
    fullName: overrides.fullName ?? `Test ${overrides.role}`,
    role: overrides.role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: sessionId,
    ...(overrides.teacherProfile ? { teacherProfile: overrides.teacherProfile } : {}),
  } as unknown as IUser;
  const token = signAccessToken(user, sessionId);
  return { user, token };
}

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/study-plans", studyPlanRoutes);
  testApp.use("/api/students", studentStudyPlanRoutes);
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

describe("Study Plan routes, creation, regeneration & dynamic progress", () => {
  it("POST /api/study-plans returns 400 PLAN_INPUT_INVALID when examDate is less than today + 7 days", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);

    const tooSoon = addDays(toVnDateKey(new Date()), 3);
    const res = await fetch(`${baseUrl}/api/study-plans`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        targetBand: 7.0,
        examDate: tooSoon,
        weeklyHours: 8,
        preferredDays: [1, 3, 5],
        focusSkills: ["reading"],
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("PLAN_INPUT_INVALID");
  });

  it("POST /api/study-plans archives prior active plan, updates User preferences, and creates active plan (201)", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const examDateStr = addDays(toVnDateKey(new Date()), 30);
    const planId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);

    const intelSpy = vi
      .spyOn(studentIntelligence, "getStudentIntelligence")
      .mockResolvedValueOnce({
      rollingMockBand: {
        listening: 6.0,
        reading: 6.5,
        writing: null,
        speaking: null,
        overall: null,
        mockAttemptsCount: 1,
        windowSizeUsed: 1,
      },
      groupTypeMatrix: [],
      writingCriteriaAvg: null,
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

    vi.spyOn(AttemptModel, "distinct").mockResolvedValue([] as never);
    const archiveSpy = vi
      .spyOn(PracticePlanModel, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    const createSpy = vi
      .spyOn(PracticePlanModel, "create")
      .mockImplementationOnce(async (doc: unknown) => ({
        ...(doc as Record<string, unknown>),
        _id: planId,
        createdAt: new Date(),
        updatedAt: new Date(),
      }) as never);
    const userUpdateSpy = vi
      .spyOn(UserModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const res = await fetch(`${baseUrl}/api/study-plans`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        targetBand: 7.5,
        examDate: examDateStr,
        weeklyHours: 10,
        preferredDays: [1, 3, 5],
        focusSkills: ["writing"],
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      data: { plan: { id: string; status: string } };
    };
    expect(body.data.plan.id).toBe(planId.toString());
    expect(body.data.plan.status).toBe("active");

    expect(archiveSpy).toHaveBeenCalledWith(
      { userId: student._id, status: "active" },
      { $set: { status: "archived" } }
    );
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(intelSpy).toHaveBeenCalledWith(
      student._id.toString(),
      expect.any(Array),
      7.5,
      new Date(`${examDateStr}T00:00:00.000Z`),
      { excludeHiddenPlacement: true }
    );
    expect(userUpdateSpy).toHaveBeenCalledWith(
      { _id: student._id },
      expect.objectContaining({
        $set: expect.objectContaining({
          targetBand: 7.5,
          examDate: new Date(`${examDateStr}T00:00:00.000Z`),
          studyPreferences: expect.objectContaining({
            weeklyHours: 10,
            preferredDays: [1, 3, 5],
            focusSkills: ["writing"],
          }),
        }),
      })
    );
  });

  it("POST /api/study-plans/current/regenerate returns 404 if no active plan exists", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(PracticePlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);

    const res = await fetch(`${baseUrl}/api/study-plans/current/regenerate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(404);
  });

  it("GET /api/study-plans/current dynamically computes completedCount from VN-date matching practice Attempts", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const todayKey = toVnDateKey(new Date());
    const weekStart = addDays(todayKey, -1);
    const weekEnd = addDays(todayKey, 5);
    const nextWeekStart = addDays(todayKey, 6);
    const nextWeekEnd = addDays(todayKey, 12);

    const suggestedExamId = new mongoose.Types.ObjectId();
    const otherReadingExamId = new mongoose.Types.ObjectId();
    const outOfWeekExamId = new mongoose.Types.ObjectId();
    const item1Id = new mongoose.Types.ObjectId();
    const item2Id = new mongoose.Types.ObjectId();
    const item3Id = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(PracticePlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: planId,
        userId: student._id,
        status: "active",
        inputs: {
          targetBand: 7.5,
          examDate: new Date(`${nextWeekEnd}T00:00:00+07:00`),
          weeklyHours: 8,
          preferredDays: [1, 3, 5],
          focusSkills: ["reading"],
        },
        baseline: { bands: { reading: 6.0 }, generatedAt: new Date() },
        algorithmVersion: "plan.v1",
        createdAt: new Date(),
        updatedAt: new Date(),
        weeks: [
          {
            index: 1,
            startDate: weekStart,
            endDate: weekEnd,
            label: "Tuần 1",
            items: [
              {
                _id: item1Id,
                skill: "reading",
                groupType: "matching_headings",
                targetCount: 3,
                minutesEach: 20,
                reason: "Độ chính xác Matching Headings 45%",
                suggestedExamIds: [suggestedExamId],
              },
              {
                _id: item2Id,
                skill: "writing",
                writingTaskType: "opinion",
                targetCount: 1,
                minutesEach: 45,
                reason: "Luyện Task 2 opinion",
                suggestedExamIds: [],
              },
            ],
          },
          {
            index: 2,
            startDate: nextWeekStart,
            endDate: nextWeekEnd,
            label: "Tuần 2",
            items: [
              {
                _id: item3Id,
                skill: "reading",
                groupType: "matching_headings",
                targetCount: 2,
                minutesEach: 20,
                reason: "Tuần sau",
                suggestedExamIds: [outOfWeekExamId],
              },
            ],
          },
        ],
      }),
    } as never);

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          // Match 1: by suggestedExamId in week 1
          {
            _id: new mongoose.Types.ObjectId(),
            examId: suggestedExamId,
            examKind: "practice",
            status: "submitted",
            skills: ["reading"],
            submittedAt: new Date(`${todayKey}T10:00:00+07:00`),
            resultDetails: [],
          },
          // Match 2: by skill + groupType in week 1
          {
            _id: new mongoose.Types.ObjectId(),
            examId: otherReadingExamId,
            examKind: "practice",
            status: "expired",
            skills: ["reading"],
            submittedAt: new Date(`${todayKey}T12:00:00+07:00`),
            resultDetails: [{ skill: "reading", groupType: "matching_headings" }],
          },
          // Match for item 2 (writing task type via exam metadata)
          {
            _id: new mongoose.Types.ObjectId(),
            examId: outOfWeekExamId,
            examKind: "practice",
            status: "submitted",
            skills: ["writing"],
            submittedAt: new Date(`${todayKey}T14:00:00+07:00`),
            resultDetails: [{ skill: "writing", groupType: "writing_task_2" }],
          },
        ]),
      }),
    } as never);

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: outOfWeekExamId,
            sections: [
              {
                skill: "writing",
                part: 2,
                questionGroups: [
                  { groupType: "writing_task_2", config: { writingTaskType: "opinion" } },
                ],
              },
            ],
          },
        ]),
      }),
    } as never);

    const res = await fetch(`${baseUrl}/api/study-plans/current`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        currentWeekIndex: number;
        progress: Array<{ itemId: string; completedCount: number; targetCount: number }>;
      };
    };

    expect(body.data.currentWeekIndex).toBe(1);
    const p1 = body.data.progress.find((p) => p.itemId === item1Id.toString());
    const p2 = body.data.progress.find((p) => p.itemId === item2Id.toString());
    const p3 = body.data.progress.find((p) => p.itemId === item3Id.toString());
    expect(p1?.completedCount).toBe(2);
    expect(p2?.completedCount).toBe(1);
    expect(p3?.completedCount).toBe(0);
  });

  it("GET /api/students/:id/study-plan enforces canStaffViewStudent (403 when unauthorized, 200 when authorized)", async () => {
    const { user: teacher, token } = makeAuthUser({ role: "teacher" });
    const studentId = new mongoose.Types.ObjectId().toString();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(teacher),
    } as never);
    vi.spyOn(studentAccess, "canStaffViewStudent").mockResolvedValueOnce(false);

    const forbiddenRes = await fetch(
      `${baseUrl}/api/students/${studentId}/study-plan`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(forbiddenRes.status).toBe(403);

    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(teacher),
    } as never);
    vi.spyOn(studentAccess, "canStaffViewStudent").mockResolvedValueOnce(true);
    vi.spyOn(PracticePlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);

    const okRes = await fetch(
      `${baseUrl}/api/students/${studentId}/study-plan`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { data: { plan: unknown } };
    expect(body.data.plan).toBeNull();
  });

  it("masks placement attempt scores & review answers when PlacementInvitation.showScoreAfterSubmit === false or PlacementResult.visibleToStudent === false", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();

    // 1. getAttemptResult masked when PlacementResult.visibleToStudent === false
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        examId,
        assignmentId: null,
        examKind: "mock",
        examPurpose: "placement",
        status: "submitted",
        startedAt: new Date(Date.now() - 600_000),
        submittedAt: new Date(),
        scores: { listeningBand: 6.5, readingBand: 7.0, overallBand: 7.0 },
        answers: [{ questionId: qId, value: "cat" }],
        resultDetails: [
          {
            questionId: qId,
            questionNumber: 1,
            groupType: "form_completion",
            skill: "listening",
            studentAnswer: "cat",
            acceptedAnswers: ["cat"],
            isCorrect: true,
            explanation: "Because cat",
            points: 1,
            prompt: "Q1",
          },
        ],
        correctCount: 1,
        wrongCount: 0,
        blankCount: 0,
        questionCount: 1,
        totalPoints: 1,
      }),
    } as never);
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ visibleToStudent: false }),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ showScoreAfterSubmit: true }),
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          title: "Placement Exam",
          durationMinutes: 60,
          kind: "mock",
          scoringMode: "band",
          status: "published",
          sections: [],
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce(null as never);

    const res = await getAttemptResult(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(res.showScore).toBe(false);
    expect(res.scores).toEqual({});
    expect(res.details[0].acceptedAnswers).toEqual([]);
    expect(res.details[0].explanation).toBeNull();

    // 2. getAttemptReview masked when PlacementInvitation.showScoreAfterSubmit === false
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        examId,
        assignmentId: null,
        examKind: "mock",
        examPurpose: "placement",
        status: "submitted",
        answers: [{ questionId: qId, value: "cat" }],
        questionOrder: [],
      }),
    } as never);
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(null),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ showScoreAfterSubmit: false }),
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: examId,
        title: "Placement Exam",
        durationMinutes: 60,
        kind: "mock",
        scoringMode: "band",
        sections: [],
      }),
    } as never);

    const review = await getAttemptReview(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(review.showScore).toBe(false);
  });
});
