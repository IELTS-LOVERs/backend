import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { minioPresignClient } from "../../config/minio.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { SpeakingRecordingModel } from "../speaking/speaking-recording.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { GradingClaimModel } from "./grading-claim.model.js";
import * as gradingService from "./grading.service.js";
import { WritingReviewModel } from "./writing-review.model.js";
import { WritingRevisionModel } from "../writing-revisions/writing-revision.model.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
import { TeacherGradingRequestModel } from "../billing/teacher-grading-request.model.js";
import { InAppNotificationModel } from "../notifications/notification.model.js";
import { PlacementInvitationModel } from "../placement/placement-invitation.model.js";
import { PlacementResultModel } from "../placement/placement-result.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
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

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  id: mongoose.Types.ObjectId = new mongoose.Types.ObjectId(),
  teacherProfile?: { mode: "full" | "grader"; canGradeSpeaking?: boolean; canGradeWriting?: boolean }
) {
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}@example.com`,
    role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: sessionId,
    ...(teacherProfile ? { teacherProfile } : {}),
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockReturnValue({
    select: vi.fn().mockResolvedValue(user),
  } as never);

  return { user, token: signAccessToken(user, sessionId) };
}

describe("gradeWriting preserves & includes speakingBand in overallBand", () => {
  it("computes 4-skill overallBand when speakingBand was already graded before Writing", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();

    vi.spyOn(GradingClaimModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingRevisionModel, "find").mockReturnValue({
      lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    const mockAttempt = {
      _id: attemptId,
      studentId: new mongoose.Types.ObjectId(),
      status: "submitted",
      examKind: "mock",
      examId: { createdBy: teacherId, kind: "mock", scoringMode: "band" },
      scores: {
        listeningBand: 7.0,
        readingBand: 7.5,
        speakingBand: 7.0,
      } as Record<string, number | undefined>,
      save: vi.fn(),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    // (7.0 + 7.5 + 6.5 + 7.0) / 4 = 7.0 (without speaking: (7+7.5+6.5)/3 = 7.0 -> pick 8.0 speaking so avg differs!)
    mockAttempt.scores.speakingBand = 8.0;
    // (7.0 + 7.5 + 6.5 + 8.0) / 4 = 7.25 -> 7.5 (without speaking: (7+7.5+6.5)/3 = 7.0!)
    const res = await gradingService.gradeWriting(
      {
        attemptId: attemptId.toString(),
        task1: { score: 6.5 },
        task2: { score: 6.5 },
      },
      teacherId.toString(),
      "teacher"
    );

    expect(res.attemptOverallBand).toBe(7.5);
    expect(mockAttempt.scores.overallBand).toBe(7.5);
  });
});

describe("Speaking grading via POST/PATCH/DELETE /api/speaking-evaluations", () => {
  it("POST /api/speaking-evaluations with attemptId grades mock attempt, updates speakingBand + 4-skill overallBand, and rejects duplicate with 409", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("teacher", teacherId);

    const attemptDoc = {
      _id: attemptId,
      studentId,
      examId: { _id: examId, createdBy: teacherId, kind: "mock" },
      assignmentId: null,
      status: "submitted",
      examKind: "mock",
      scores: { listeningBand: 7.0, readingBand: 7.5, writingBand: 6.5 } as Record<string, number | undefined>,
      save: vi.fn().mockResolvedValue(undefined),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(attemptDoc),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingEvaluationModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId,
      teacherId,
      attemptId,
      examId,
      source: "attempt",
      countsTowardBand: true,
      evaluatedAt: new Date(),
      criteria: { fc: 8, lr: 8, gra: 8, p: 8 },
      overallBand: 8.0,
      perQuestion: [{ questionId: qId, note: "Clear", markers: [{ atSec: 5, note: "Good idiom" }] }],
    } as never);

    const res = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptId: attemptId.toString(),
        criteria: { fc: 8, lr: 8, gra: 8, p: 8 },
        notes: "Strong performance",
        perQuestion: [{ questionId: qId.toString(), note: "Clear", markers: [{ atSec: 5, note: "Good idiom" }] }],
      }),
    });

    expect(res.status).toBe(201);
    expect(attemptDoc.scores.speakingBand).toBe(8.0);
    // (7.0 + 7.5 + 6.5 + 8.0) / 4 = 7.25 -> 7.5
    expect(attemptDoc.scores.overallBand).toBe(7.5);
    expect(attemptDoc.save).toHaveBeenCalledOnce();

    // Duplicate POST returns 409
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(attemptDoc),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });

    const dupRes = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptId: attemptId.toString(),
        overallBand: 7.0,
      }),
    });
    expect(dupRes.status).toBe(409);
  });

  it("POST /api/speaking-evaluations on practice attempt sets countsTowardBand=false and does NOT write Attempt.scores", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("teacher", teacherId);

    const attemptDoc = {
      _id: attemptId,
      studentId,
      examId: { _id: examId, createdBy: teacherId, kind: "practice" },
      assignmentId: null,
      status: "submitted",
      examKind: "practice",
      scoringMode: "raw",
      scores: {} as Record<string, unknown>,
      save: vi.fn(),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(attemptDoc),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null);
    const createSpy = vi.spyOn(SpeakingEvaluationModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId,
      teacherId,
      attemptId,
      examId,
      source: "attempt",
      countsTowardBand: false,
      evaluatedAt: new Date(),
      overallBand: 8.5,
    } as never);

    const res = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptId: attemptId.toString(),
        overallBand: 8.5,
      }),
    });

    expect(res.status).toBe(201);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "attempt",
        countsTowardBand: false,
      })
    );
    expect(attemptDoc.scores.speakingBand).toBeUndefined();
    expect(attemptDoc.save).not.toHaveBeenCalled();
  });

  it("PATCH /api/speaking-evaluations/:id uses canGradeAttempt when attemptId exists (blocks revoked grader, lets exam owner update) and recalculates mock Attempt.scores", async () => {
    const graderId = new mongoose.Types.ObjectId();
    const ownerTeacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const evalId = new mongoose.Types.ObjectId();

    const evalRow = {
      _id: evalId,
      attemptId,
      studentId,
      teacherId: graderId,
      source: "attempt",
      overallBand: 6.5,
    };
    const attemptDoc = {
      _id: attemptId,
      studentId,
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: ownerTeacherId, kind: "mock" },
      assignmentId: null,
      status: "submitted",
      examKind: "mock",
      scores: { listeningBand: 7.0, readingBand: 7.0, writingBand: 7.0, speakingBand: 6.5 },
      save: vi.fn().mockResolvedValue(undefined),
    };

    // 1. Revoked grader (student no longer in scope) gets 403 even though teacherId === graderId
    const { token: graderToken } = mockAuthUser("teacher", graderId, {
      mode: "grader",
      canGradeSpeaking: true,
    });
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [],
      classIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    vi.spyOn(SpeakingEvaluationModel, "findById").mockResolvedValueOnce(evalRow as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(attemptDoc),
    } as never);

    const revokedRes = await fetch(`${baseUrl}/api/speaking-evaluations/${evalId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${graderToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ overallBand: 7.5 }),
    });
    expect(revokedRes.status).toBe(403);

    // 2. Owning full teacher CAN edit grader's evaluation and recalculate scores
    const { token: ownerToken } = mockAuthUser("teacher", ownerTeacherId);
    vi.spyOn(SpeakingEvaluationModel, "findById").mockResolvedValueOnce(evalRow as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(attemptDoc),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "findByIdAndUpdate").mockResolvedValueOnce({
      ...evalRow,
      overallBand: 8.0,
    } as never);

    const ownerRes = await fetch(`${baseUrl}/api/speaking-evaluations/${evalId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ overallBand: 8.0 }),
    });
    expect(ownerRes.status).toBe(200);
    expect(attemptDoc.scores.speakingBand).toBe(8.0);
    // (7 + 7 + 7 + 8) / 4 = 7.25 -> 7.5
    expect((attemptDoc.scores as Record<string, number>).overallBand).toBe(7.5);
  });

  it("DELETE /api/speaking-evaluations/:id rejects with 409 when source === 'attempt'", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const evalId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("teacher", teacherId);

    vi.spyOn(SpeakingEvaluationModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: evalId,
        teacherId,
        source: "attempt",
        attemptId: new mongoose.Types.ObjectId(),
      }),
    } as never);

    const res = await fetch(`${baseUrl}/api/speaking-evaluations/${evalId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(409);
  });
});

describe("Speaking grading queue & detail endpoints", () => {
  it("GET /api/grading/speaking/pending and GET /api/attempts/:id/speaking-grading return scoped data with presigned recording URL", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const qId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("teacher", teacherId);

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: examId,
            title: "Speaking Mock 01",
            kind: "mock",
            createdBy: teacherId,
            sections: [
              {
                skill: "speaking",
                part: 1,
                questionGroups: [{ questions: [{ _id: qId }] }],
              },
            ],
          },
        ]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      {
        metadata: [{ totalPending: 1 }],
        items: [
          {
            _id: attemptId,
            examId,
            submittedAt: new Date("2026-12-01T10:00:00Z"),
            suspicious: false,
            student: { fullName: "Nguyen Van A", email: "a@test.com" },
          },
        ],
      },
    ] as never);
    vi.spyOn(GradingClaimModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    const pendingRes = await fetch(`${baseUrl}/api/grading/speaking/pending`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as {
      data: Array<{ attemptId: string; questionCount: number }>;
      meta: { totalPending: number };
    };
    expect(pendingBody.meta.totalPending).toBe(1);
    expect(pendingBody.data[0]).toMatchObject({
      attemptId: attemptId.toString(),
      questionCount: 1,
    });

    // Now test GET /api/attempts/:id/speaking-grading
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId: { _id: studentId, fullName: "Nguyen Van A" },
        examId: {
          _id: examId,
          title: "Speaking Mock 01",
          kind: "mock",
          createdBy: teacherId,
          sections: [
            {
              skill: "speaking",
              part: 2,
              title: "Part 2",
              questionGroups: [
                {
                  groupType: "speaking_part_2",
                  config: {
                    cueCard: "Describe a memorable trip",
                    bulletPoints: ["Where", "When"],
                  },
                  questions: [{ _id: qId, questionNumber: 1, prompt: "Describe a memorable trip" }],
                },
              ],
            },
          ],
        },
        assignmentId: null,
        status: "submitted",
        examKind: "mock",
        resultDetails: [],
      }),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: new mongoose.Types.ObjectId(),
            questionId: qId,
            part: 2,
            take: 1,
            isSelected: true,
            status: "uploaded",
            mediaId,
            durationMs: 45_000,
          },
        ]),
      }),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: mediaId, key: "recordings/rec.webm" }]),
      }),
    } as never);
    vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValueOnce(
      "https://minio.local/rec.webm"
    );
    vi.spyOn(SpeakingEvaluationModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    const detailRes = await fetch(`${baseUrl}/api/attempts/${attemptId}/speaking-grading`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      data: {
        attemptId: string;
        parts: Array<{
          part: number;
          questions: Array<{
            questionId: string;
            cueCard?: string;
            bulletPoints?: string[];
            recording: { url: string; durationMs: number } | null;
          }>;
        }>;
      };
    };
    expect(detailBody.data.attemptId).toBe(attemptId.toString());
    expect(detailBody.data.parts[0].questions[0]).toMatchObject({
      questionId: qId.toString(),
      cueCard: "Describe a memorable trip",
      bulletPoints: ["Where", "When"],
      recording: { url: "https://minio.local/rec.webm", durationMs: 45_000 },
    });
  });

  it("POST /api/speaking-evaluations with attemptId completes active TeacherGradingRequest for Practice Speaking", async () => {
    const graderId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();

    const { token } = mockAuthUser("teacher", graderId, {
      mode: "grader",
      canGradeSpeaking: true,
    });

    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      classIds: [],
      studentIds: [],
      canGradeWriting: false,
      canGradeSpeaking: true,
      canGradePaidRequests: true,
    });

    const attemptDoc = {
      _id: attemptId,
      studentId,
      examId: { _id: examId, createdBy: new mongoose.Types.ObjectId(), kind: "practice" },
      assignmentId: null,
      status: "submitted",
      examKind: "practice",
      scoringMode: "raw",
      bandScores: {},
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(attemptDoc),
    } as never);
    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }),
      }),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(SpeakingEvaluationModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId,
      attemptId,
      examId,
      teacherId: graderId,
      source: "attempt",
      countsTowardBand: false,
      criteria: { fc: 7, lr: 7, gra: 7, p: 7 },
      overallBand: 7,
      notes: "Good pace",
      evaluatedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    const updateManySpy = vi
      .spyOn(TeacherGradingRequestModel, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const res = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        attemptId: attemptId.toString(),
        criteria: { fc: 7, lr: 7, gra: 7, p: 7 },
        overallBand: 7,
        notes: "Good pace",
      }),
    });

    expect(res.status).toBe(201);
    expect(updateManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId,
        skill: "speaking",
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: "completed",
          completedBy: graderId,
        }),
      })
    );
  });

  it("POST /api/speaking-evaluations omits numeric Band from notifyUser when placement attempt hides score", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("teacher", teacherId);

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        examId: { _id: examId, createdBy: teacherId, kind: "mock", purpose: "placement" },
        assignmentId: null,
        status: "submitted",
        examKind: "mock",
        examPurpose: "placement",
        scores: {},
        save: vi.fn().mockResolvedValue(undefined),
      }),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingEvaluationModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId,
      teacherId,
      attemptId,
      examId,
      source: "attempt",
      countsTowardBand: true,
      evaluatedAt: new Date(),
      overallBand: 7.5,
    } as never);
    vi.spyOn(PlacementResultModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ visibleToStudent: true }),
      }),
    } as never);
    vi.spyOn(PlacementInvitationModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ showScoreAfterSubmit: false }),
      }),
    } as never);
    const notifSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValueOnce({} as never);

    const res = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptId: attemptId.toString(),
        overallBand: 7.5,
      }),
    });

    expect(res.status).toBe(201);
    await vi.waitFor(() => {
      expect(notifSpy).toHaveBeenCalledTimes(1);
    });
    const payload = notifSpy.mock.calls[0]?.[0] as unknown as {
      body: string;
      metadata: Record<string, unknown>;
    };
    expect(payload.body).not.toMatch(/\d/);
    expect(payload.metadata).not.toHaveProperty("overallBand");
  });

  it("POST /api/speaking-evaluations falls back safely when PlacementInvitationModel.findOne mockResolvedValueOnce is exhausted", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const { token } = mockAuthUser("teacher", teacherId);

    // Exhaust mockResolvedValueOnce prior to the route call
    vi.spyOn(PlacementInvitationModel, "findOne").mockResolvedValueOnce({
      showScoreAfterSubmit: true,
    } as never);
    await PlacementInvitationModel.findOne({ attemptId });

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        examId: { _id: examId, createdBy: teacherId, kind: "mock", purpose: "placement" },
        assignmentId: null,
        status: "submitted",
        examKind: "mock",
        examPurpose: "placement",
        scores: {},
        save: vi.fn().mockResolvedValue(undefined),
      }),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingEvaluationModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      studentId,
      teacherId,
      attemptId,
      examId,
      source: "attempt",
      countsTowardBand: true,
      evaluatedAt: new Date(),
      overallBand: 6.5,
    } as never);
    const notifSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValueOnce({} as never);

    const res = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptId: attemptId.toString(),
        overallBand: 6.5,
      }),
    });

    expect(res.status).toBe(201);
    await vi.waitFor(() => {
      expect(notifSpy).toHaveBeenCalledTimes(1);
    });
  });
});
