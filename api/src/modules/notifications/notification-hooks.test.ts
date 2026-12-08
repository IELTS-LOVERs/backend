import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
import { AiJobModel, type IAiJob } from "../ai-gateway/ai-job.model.js";
import { AiJobWorker } from "../ai-gateway/ai-job.worker.js";
import type { AiQuotaService } from "../ai-gateway/ai-quota.service.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import * as assignmentService from "../assignments/assignment.service.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { BillingPlanModel } from "../billing/billing-plan.model.js";
import * as billingService from "../billing/billing.service.js";
import { SubscriptionModel } from "../billing/subscription.model.js";
import { TeacherGradingRequestModel } from "../billing/teacher-grading-request.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";
import * as gradingService from "../grading/grading.service.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { speakingRoutes } from "../speaking/speaking.routes.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { WritingRevisionModel } from "../writing-revisions/writing-revision.model.js";
import { InAppNotificationModel } from "./notification.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/speaking-evaluations", speakingRoutes);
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

describe("Notification event hooks & Invariant #3 (showScoreAfterSubmit === false)", () => {
  it("gradeWriting notifies student and omits numeric scores when showScoreAfterSubmit === false", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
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
    vi.spyOn(ExamModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(TeacherGradingRequestModel, "updateMany").mockResolvedValue({
      modifiedCount: 0,
    } as never);

    const hiddenAttempt = {
      _id: attemptId,
      studentId,
      status: "submitted",
      examKind: "mock",
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: teacherId, kind: "mock", scoringMode: "band" },
      assignmentId: {
        _id: new mongoose.Types.ObjectId(),
        teacherId,
        showScoreAfterSubmit: false,
      },
      scores: {},
      save: vi.fn(),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(hiddenAttempt),
    } as never);

    const notifCreateSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() } as never);

    await gradingService.gradeWriting(
      { attemptId: attemptId.toString(), task1: { score: 7.5 }, task2: { score: 7.5 } },
      teacherId.toString(),
      "teacher"
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(notifCreateSpy).toHaveBeenCalledTimes(1);
    const hiddenCall = notifCreateSpy.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(hiddenCall.userId).toEqual(studentId);
    expect(hiddenCall.type).toBe("grading_done");
    expect(String(hiddenCall.title)).not.toContain("7.5");
    expect(String(hiddenCall.body)).not.toContain("7.5");
    expect(JSON.stringify(hiddenCall.metadata ?? {})).not.toContain("7.5");
  });

  it("POST /api/speaking-evaluations notifies student and omits numeric scores when showScoreAfterSubmit === false", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const sessionId = `sess-${teacherId.toString()}`;
    const teacherUser = {
      _id: teacherId,
      email: "teacher@test.com",
      role: "teacher",
      status: "active",
      tokenVersion: 0,
      activeSessionId: sessionId,
    } as unknown as IUser;

    vi.spyOn(UserModel, "findById").mockReturnValue({
      select: vi.fn().mockResolvedValue(teacherUser),
    } as never);

    const attemptDoc = {
      _id: attemptId,
      studentId,
      status: "submitted",
      examKind: "mock",
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: teacherId, kind: "mock" },
      assignmentId: {
        _id: new mongoose.Types.ObjectId(),
        teacherId,
        showScoreAfterSubmit: false,
      },
      scores: {},
      save: vi.fn(),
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
      evaluatedAt: new Date(),
      overallBand: 8.0,
    } as never);
    vi.spyOn(TeacherGradingRequestModel, "updateMany").mockResolvedValueOnce({
      modifiedCount: 0,
    } as never);

    const notifCreateSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() } as never);

    const token = signAccessToken(teacherUser, sessionId);
    const res = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        attemptId: attemptId.toString(),
        overallBand: 8.0,
      }),
    });
    expect(res.status).toBe(201);
    await new Promise((r) => setTimeout(r, 0));

    expect(notifCreateSpy).toHaveBeenCalledTimes(1);
    const payload = notifCreateSpy.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(payload.type).toBe("grading_done");
    expect(String(payload.title)).not.toMatch(/\b8(\.0)?\b/);
    expect(String(payload.body)).not.toMatch(/\b8(\.0)?\b/);
    expect(payload.metadata).toEqual({
      attemptId: attemptId.toString(),
      skill: "speaking",
    });
  });

  it("AiJobWorker emits ai_done notification on writing_feedback and exam_import_parse success", async () => {
    const userId = new mongoose.Types.ObjectId();
    const jobId = new mongoose.Types.ObjectId();
    const targetId = new mongoose.Types.ObjectId();
    const fakeQuota = {
      reserve: vi.fn(),
      commit: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as AiQuotaService;

    const worker = new AiJobWorker({ quotaService: fakeQuota });
    worker.registerHandler("writing_feedback", async () => ({
      collection: "aiwritingfeedbacks",
      id: new mongoose.Types.ObjectId(),
    }));
    worker.registerHandler("exam_import_parse", async () => ({
      collection: "exam_import_jobs",
      id: targetId,
    }));

    vi.spyOn(AiJobModel, "findOneAndUpdate").mockResolvedValue({
      _id: jobId,
      status: "succeeded",
    } as never);
    const notifCreateSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() } as never);

    await worker.processJob({
      _id: jobId,
      type: "writing_feedback",
      status: "running",
      requestedBy: userId,
      targetRef: { kind: "attempt", id: targetId },
      attempts: 1,
    } as unknown as IAiJob);

    await worker.processJob({
      _id: new mongoose.Types.ObjectId(),
      type: "exam_import_parse",
      status: "running",
      requestedBy: userId,
      targetRef: { kind: "import_job", id: targetId },
      attempts: 1,
    } as unknown as IAiJob);

    await new Promise((r) => setTimeout(r, 0));
    expect(notifCreateSpy).toHaveBeenCalledTimes(2);
    const writingNotif = notifCreateSpy.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    const importNotif = notifCreateSpy.mock.calls[1]?.[0] as unknown as Record<string, unknown>;
    expect(writingNotif.type).toBe("ai_done");
    expect(writingNotif.linkUrl).toBe(`/student/results/${targetId.toString()}`);
    expect(importNotif.type).toBe("ai_done");
    expect(importNotif.linkUrl).toBe(`/teacher/materials/import/${targetId.toString()}`);
  });

  it("AiJobWorker suppresses ai_done notification when recipient is student with hidden score", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const fakeQuota = {
      reserve: vi.fn(),
      commit: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as AiQuotaService;

    const worker = new AiJobWorker({ quotaService: fakeQuota });
    worker.registerHandler("writing_feedback", async () => ({
      collection: "aiwritingfeedbacks",
      id: new mongoose.Types.ObjectId(),
    }));

    vi.spyOn(AiJobModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      status: "succeeded",
    } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: attemptId,
          studentId,
          assignmentId: { showScoreAfterSubmit: false },
        }),
      }),
    } as never);
    const notifCreateSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() } as never);

    await worker.processJob({
      _id: new mongoose.Types.ObjectId(),
      type: "writing_feedback",
      status: "running",
      requestedBy: studentId,
      targetRef: { kind: "attempt", id: attemptId },
      attempts: 1,
    } as unknown as IAiJob);

    await new Promise((r) => setTimeout(r, 0));
    expect(notifCreateSpy).not.toHaveBeenCalled();
  });

  it("PATCH /api/speaking-evaluations/:id omits numeric band in notification when showScoreAfterSubmit === false", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const evalId = new mongoose.Types.ObjectId();
    const sessionId = `sess-${teacherId.toString()}`;
    const teacherUser = {
      _id: teacherId,
      email: "teacher-patch@test.com",
      role: "teacher",
      status: "active",
      tokenVersion: 0,
      activeSessionId: sessionId,
    } as unknown as IUser;

    vi.spyOn(UserModel, "findById").mockReturnValue({
      select: vi.fn().mockResolvedValue(teacherUser),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "findById").mockResolvedValueOnce({
      _id: evalId,
      attemptId,
      studentId,
      teacherId,
      source: "attempt",
    } as never);
    const attemptDoc = {
      _id: attemptId,
      studentId,
      status: "submitted",
      examKind: "mock",
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: teacherId, kind: "mock" },
      assignmentId: {
        _id: new mongoose.Types.ObjectId(),
        teacherId,
        showScoreAfterSubmit: false,
      },
      scores: {},
      save: vi.fn(),
    };
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce(attemptDoc),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "findByIdAndUpdate").mockResolvedValueOnce({
      _id: evalId,
      studentId,
      teacherId,
      attemptId,
      evaluatedAt: new Date(),
      overallBand: 7.5,
    } as never);
    const notifCreateSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId() } as never);

    const token = signAccessToken(teacherUser, sessionId);
    const res = await fetch(`${baseUrl}/api/speaking-evaluations/${evalId.toString()}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ overallBand: 7.5 }),
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 0));

    expect(notifCreateSpy).toHaveBeenCalledTimes(1);
    const payload = notifCreateSpy.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(payload.type).toBe("grading_done");
    expect(String(payload.title)).not.toContain("7.5");
    expect(String(payload.body)).not.toContain("7.5");
    expect(payload.metadata).toEqual({
      attemptId: attemptId.toString(),
      skill: "speaking",
    });
  });

  it("assignmentService.create notifies class students with assignment_new", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();

    vi.spyOn(ExamModel, "findById").mockResolvedValueOnce({
      _id: examId,
      title: "Mock Test 01",
      status: "published",
      kind: "mock",
    } as never);
    vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
      _id: classId,
      teacherId,
      students: [s1, s2],
    } as never);
    vi.spyOn(AssignmentModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      examId,
      teacherId,
      classId,
      status: "active",
      maxAttempts: 1,
      shuffleQuestions: false,
      showScoreAfterSubmit: true,
    } as never);

    const bulkSpy = vi
      .spyOn(InAppNotificationModel, "insertMany")
      .mockResolvedValueOnce([] as never);

    await assignmentService.create(
      {
        examId: examId.toString(),
        classId: classId.toString(),
        maxAttempts: 1,
        shuffleQuestions: false,
        showScoreAfterSubmit: true,
        allowPractice: false,
      },
      teacherId.toString(),
      "teacher"
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(bulkSpy).toHaveBeenCalledTimes(1);
    const docs = bulkSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>;
    expect(docs).toHaveLength(2);
    expect(docs[0]?.type).toBe("assignment_new");
  });

  it("billingService.applyPaidOrderSideEffects emits billing_paid notification", async () => {
    const userId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();

    vi.spyOn(BillingPlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        code: "PRO_1M",
        name: "Gói PRO 1 tháng",
        type: "subscription",
        durationDays: 30,
      }),
    } as never);
    vi.spyOn(SubscriptionModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(SubscriptionModel, "findOneAndUpdate").mockResolvedValueOnce({} as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);

    const notifCreateSpy = vi
      .spyOn(InAppNotificationModel, "create")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() } as never);

    await billingService.applyPaidOrderSideEffects({
      _id: orderId,
      orderCode: "IL12345678",
      userId,
      itemType: "plan",
      itemId: "PRO_1M",
      planCode: "PRO_1M",
      paidAt: new Date(),
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(notifCreateSpy).toHaveBeenCalledTimes(1);
    const payload = notifCreateSpy.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(payload.type).toBe("billing_paid");
    expect(payload.userId).toEqual(userId);
  });
});
