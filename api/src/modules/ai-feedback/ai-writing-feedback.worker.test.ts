import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../../common/errors/AppError.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import * as aiGatewayService from "../ai-gateway/ai-gateway.service.js";
import * as aiJsonModule from "../ai-gateway/ai-json.js";
import { AiJobModel, type IAiJob } from "../ai-gateway/ai-job.model.js";
import { AiJobWorker } from "../ai-gateway/ai-job.worker.js";
import { AiProviderError } from "../ai-gateway/openrouter.client.js";
import { aiQuotaService } from "../ai-gateway/ai-quota.service.js";
import { AiSettingsModel, buildDefaultAiSettings } from "../ai-gateway/ai-settings.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { AiWritingFeedbackModel } from "./ai-writing-feedback.model.js";
import {
  getWritingFeedback,
  requestWritingFeedback,
} from "./ai-writing-feedback.service.js";
import {
  handleWritingFeedbackJob,
  registerWritingFeedbackHandler,
} from "./writing-feedback.worker.js";

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

describe("ai-writing-feedback.service", () => {
  const studentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();
  const q1Id = new mongoose.Types.ObjectId();
  const q2Id = new mongoose.Types.ObjectId();
  const originalAiEnabled = env.AI_FEATURES_ENABLED;

  beforeEach(() => {
    env.AI_FEATURES_ENABLED = true;
    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    } as never);
  });

  afterEach(() => {
    env.AI_FEATURES_ENABLED = originalAiEnabled;
  });

  function makeLongEssay(words = 25) {
    return Array.from({ length: words }, (_, i) => `word${i}`).join(" ");
  }

  function makeAttempt(overrides: Record<string, unknown> = {}) {
    return {
      _id: attemptId,
      studentId,
      status: "submitted",
      examId: { _id: examId, title: "Writing Test", createdBy: teacherId },
      assignmentId: null,
      skills: ["writing"],
      answers: [],
      resultDetails: [
        {
          questionId: q1Id,
          groupType: "writing_task_1",
          skill: "writing",
          studentAnswer: makeLongEssay(25),
          prompt: "Chart prompt",
        },
        {
          questionId: q2Id,
          groupType: "writing_task_2",
          skill: "writing",
          studentAnswer: makeLongEssay(30),
          prompt: "Essay prompt",
        },
      ],
      ...overrides,
    };
  }

  it("rejects in_progress attempt with 400 EXAM_NOT_SUBMITTED", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeAttempt({ status: "in_progress" })),
    } as never);

    await expect(
      requestWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "EXAM_NOT_SUBMITTED",
    });
  });

  it("rejects student with 403 SCORE_HIDDEN when showScoreAfterSubmit is false", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(
        makeAttempt({
          assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        })
      ),
    } as never);

    await expect(
      requestWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "SCORE_HIDDEN",
    });
  });

  it("rejects essay under 20 total words with 400 VALIDATION_ERROR BEFORE enqueueAiJob (zero quota deduction)", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(
        makeAttempt({
          resultDetails: [
            {
              questionId: q2Id,
              groupType: "writing_task_2",
              skill: "writing",
              studentAnswer: "Too short essay only six words.",
              prompt: "Essay prompt",
            },
          ],
        })
      ),
    } as never);

    const enqueueSpy = vi.spyOn(aiGatewayService, "enqueueAiJob");
    const reserveSpy = vi.spyOn(aiQuotaService, "reserve");

    await expect(
      requestWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toThrow(BadRequestError);

    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(reserveSpy).not.toHaveBeenCalled();
  });

  it("blocks student re-request when feedback already succeeded and allows retry when failed", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeAttempt()),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        status: "succeeded",
        runCount: 1,
      }),
    } as never);

    await expect(
      requestWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toThrow(ConflictError);

    // Retry when failed -> succeeds and increments runCount
    const jobId = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeAttempt()),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        status: "failed",
        runCount: 1,
      }),
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockResolvedValueOnce({
      id: jobId.toString(),
      type: "writing_feedback",
      status: "queued",
      progress: 0,
      attempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const upsertSpy = vi
      .spyOn(AiWritingFeedbackModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId(), runCount: 2 } as never);
    const updateOneSpy = vi
      .spyOn(AiWritingFeedbackModel, "updateOne")
      .mockResolvedValueOnce({ acknowledged: true } as never);
    vi.spyOn(aiQuotaService, "getUsage").mockResolvedValueOnce({
      items: {
        writing_feedback: {
          tier: "PRO",
          daily: { used: 1, limit: 10 },
          monthly: { used: 1, limit: 150 },
          resetAt: new Date(),
        },
      } as never,
    });

    const result = await requestWritingFeedback(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });

    expect(result.jobId).toBe(jobId.toString());
    expect(result.status).toBe("queued");
    expect(upsertSpy).toHaveBeenCalledWith(
      { attemptId, status: { $nin: ["queued", "running"] } },
      expect.objectContaining({ $inc: { runCount: 1 } }),
      expect.any(Object)
    );
    expect(updateOneSpy).toHaveBeenCalledWith(
      { attemptId, status: "queued" },
      { $set: { jobId } }
    );
  });

  it("persists queued BEFORE enqueueAiJob and never downgrades worker-advanced status when attaching jobId", async () => {
    const jobId = new mongoose.Types.ObjectId();
    const callOrder: string[] = [];

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeAttempt()),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    const upsertSpy = vi
      .spyOn(AiWritingFeedbackModel, "findOneAndUpdate")
      .mockImplementationOnce((() => {
        callOrder.push("feedback.upsertQueued");
        return Promise.resolve({ _id: new mongoose.Types.ObjectId(), status: "queued" });
      }) as never);

    const enqueueSpy = vi
      .spyOn(aiGatewayService, "enqueueAiJob")
      .mockImplementationOnce(async () => {
        callOrder.push("enqueueAiJob");
        return {
          id: jobId.toString(),
          type: "writing_feedback",
          status: "queued",
          progress: 0,
          attempts: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      });

    const updateOneSpy = vi
      .spyOn(AiWritingFeedbackModel, "updateOne")
      .mockImplementationOnce((() => {
        callOrder.push("feedback.attachJobId");
        // Simulate worker already transitioned feedback to running/succeeded so { status: "queued" } matches 0 docs
        return Promise.resolve({ acknowledged: true, matchedCount: 0, modifiedCount: 0 });
      }) as never);

    vi.spyOn(aiQuotaService, "getUsage").mockResolvedValueOnce({
      items: {
        writing_feedback: {
          tier: "PRO",
          daily: { used: 1, limit: 10 },
          monthly: { used: 1, limit: 150 },
          resetAt: new Date(),
        },
      } as never,
    });

    const res = await requestWritingFeedback(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });

    expect(res.jobId).toBe(jobId.toString());
    expect(callOrder).toEqual(["feedback.upsertQueued", "enqueueAiJob", "feedback.attachJobId"]);
    expect(upsertSpy).toHaveBeenCalledBefore(enqueueSpy);
    expect(enqueueSpy).toHaveBeenCalledBefore(updateOneSpy);
    expect(updateOneSpy).toHaveBeenCalledWith(
      { attemptId, status: "queued" },
      { $set: { jobId } }
    );
    const attachUpdate = updateOneSpy.mock.calls[0]?.[1] as { $set?: Record<string, unknown> };
    expect(attachUpdate.$set).not.toHaveProperty("status");
  });

  it("rolls back newly created queued feedback doc if enqueueAiJob throws", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeAttempt()),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      status: "queued",
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockRejectedValueOnce(
      new ConflictError("AI_QUOTA_EXCEEDED", "Hết lượt AI.")
    );
    const deleteOneSpy = vi
      .spyOn(AiWritingFeedbackModel, "deleteOne")
      .mockResolvedValueOnce({ acknowledged: true, deletedCount: 1 } as never);

    await expect(
      requestWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toMatchObject({ errorCode: "AI_QUOTA_EXCEEDED" });

    expect(deleteOneSpy).toHaveBeenCalledWith({
      attemptId,
      status: "queued",
      jobId: { $exists: false },
    });
  });

  it("restores previous feedback state on retry if enqueueAiJob throws", async () => {
    const prevJobId = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeAttempt()),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        requestedBy: studentId,
        status: "failed",
        runCount: 2,
        jobId: prevJobId,
        errorMessage: "Provider timeout",
      }),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      status: "queued",
      runCount: 3,
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockRejectedValueOnce(
      new Error("DB write failed")
    );
    const restoreSpy = vi
      .spyOn(AiWritingFeedbackModel, "updateOne")
      .mockResolvedValueOnce({ acknowledged: true } as never);

    await expect(
      requestWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toThrow("DB write failed");

    expect(restoreSpy).toHaveBeenCalledWith(
      { attemptId, status: "queued", jobId: { $exists: false } },
      {
        $set: {
          status: "failed",
          requestedBy: studentId,
          runCount: 2,
          jobId: prevJobId,
          errorMessage: "Provider timeout",
        },
      }
    );
  });

  it("rejects with 409 AI_JOB_IN_PROGRESS before enqueueAiJob if concurrent request already claimed queued/running", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeAttempt()),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        status: "failed",
        runCount: 1,
      }),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    const enqueueSpy = vi.spyOn(aiGatewayService, "enqueueAiJob");

    await expect(
      requestWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toMatchObject({ statusCode: 409, errorCode: "AI_JOB_IN_PROGRESS" });

    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it("enforces assertScoreVisible on getWritingFeedback", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(
        makeAttempt({
          assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        })
      ),
    } as never);

    await expect(
      getWritingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toThrow(ForbiddenError);
  });
});

describe("writing-feedback.worker", () => {
  const attemptId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const q1Id = new mongoose.Types.ObjectId();
  const q2Id = new mongoose.Types.ObjectId();
  const jobId = new mongoose.Types.ObjectId();

  beforeEach(() => {
    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    } as never);
  });

  it("computes server-side taskBand & weighted overallWritingScore, locates quotes, and NEVER mutates WritingReview or Attempt scores", async () => {
    const task1Raw = "  \r\nThe chart illustrate sales growth.\n\n\nIn addition, it risen fast.  ";
    const task2Raw = "Some people think that cars are good. Other people disagree with this view.";

    vi.spyOn(AiWritingFeedbackModel, "updateOne").mockResolvedValue({
      acknowledged: true,
    } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: attemptId,
        examId,
        studentId,
        status: "submitted",
        answers: [],
        resultDetails: [
          {
            questionId: q1Id,
            groupType: "writing_task_1",
            skill: "writing",
            prompt: "Summarize the chart.",
            studentAnswer: task1Raw,
          },
          {
            questionId: q2Id,
            groupType: "writing_task_2",
            skill: "writing",
            prompt: "Discuss both views.",
            studentAnswer: task2Raw,
          },
        ],
        writingOutlines: [
          {
            questionId: q2Id,
            task: 2,
            task2: { position: "Balanced view", organisation: "parallel" },
            updatedAt: new Date(),
          },
        ],
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          sections: [
            {
              skill: "writing",
              questionGroups: [
                {
                  groupType: "writing_task_1",
                  config: { writingTaskType: "dynamic" },
                  questions: [{ _id: q1Id, prompt: "Summarize the chart." }],
                },
                {
                  groupType: "writing_task_2",
                  config: { writingTaskType: "discussion" },
                  questions: [{ _id: q2Id, prompt: "Discuss both views." }],
                },
              ],
            },
          ],
        }),
      }),
    } as never);

    // Task 1: mean(6.0, 6.0, 6.0, 6.0) = 6.0
    // Task 2: mean(6.5, 6.5, 6.5, 6.5) = 6.5
    // Weighted overall: (6.0 + 2 * 6.5) / 3 = 19 / 3 = 6.333 -> rounds to 6.5
    const chatJsonSpy = vi
      .spyOn(aiJsonModule, "chatJson")
      .mockResolvedValueOnce({
        data: {
          criteria: { ta: 6.0, cc: 6.0, lr: 6.0, gra: 6.0 },
          criteriaComments: {
            ta: "Có tổng quan.",
            cc: "Mạch lạc.",
            lr: "Từ vựng ổn.",
            gra: "Lỗi chia động từ.",
          },
          strengths: ["Có số liệu"],
          priorities: ["Sửa thì động từ"],
          errors: [
            {
              quote: "illustrate",
              category: "grammar",
              severity: "major",
              explanationVi: "Chủ ngữ số ít phải dùng illustrates.",
              correction: "illustrates",
            },
            {
              quote: "phrase not in essay",
              category: "vocabulary",
              severity: "minor",
              explanationVi: "Không thấy trong bài.",
              correction: "better",
            },
          ],
          bandUpRewrites: [
            {
              quote: "it risen fast",
              rewrite: "it rose significantly",
              targetBand: 7.5,
              rationaleVi: "Dùng quá khứ đơn và trạng từ học thuật.",
            },
          ],
          overallCommentVi: "Bài Task 1 khá ổn.",
        },
        model: "deepseek/deepseek-chat",
        usage: { promptTokens: 100, completionTokens: 200, costUsd: 0.001 },
        latencyMs: 500,
        repairsUsed: 0,
      })
      .mockResolvedValueOnce({
        data: {
          criteria: { tr: 6.5, cc: 6.5, lr: 6.5, gra: 6.5 },
          criteriaComments: {
            tr: "Trả lời đủ ý.",
            cc: "Liên kết tốt.",
            lr: "Từ vựng tự nhiên.",
            gra: "Câu phức đa dạng.",
          },
          strengths: ["Lập luận rõ"],
          priorities: ["Mở rộng ví dụ"],
          errors: [
            {
              quote: "cars are good",
              category: "register",
              severity: "minor",
              explanationVi: "Từ good hơi thông tục.",
              correction: "automobiles offer substantial benefits",
            },
          ],
          bandUpRewrites: [],
          overallCommentVi: "Bài Task 2 tốt.",
        },
        model: "deepseek/deepseek-chat",
        usage: { promptTokens: 120, completionTokens: 220, costUsd: 0.0012 },
        latencyMs: 600,
        repairsUsed: 0,
      });

    let persistedUpdate: Record<string, unknown> | undefined;
    const feedbackId = new mongoose.Types.ObjectId();
    vi.spyOn(AiWritingFeedbackModel, "findOneAndUpdate").mockImplementationOnce(((_f: unknown, u: unknown) => {
      persistedUpdate = (u as { $set: Record<string, unknown> }).$set;
      return Promise.resolve({ _id: feedbackId }) as never;
    }) as never);

    const reviewUpdateSpy = vi.spyOn(WritingReviewModel, "findOneAndUpdate");
    const reviewCreateSpy = vi.spyOn(WritingReviewModel, "create");
    const attemptUpdateSpy = vi.spyOn(AttemptModel, "updateOne");
    const attemptSaveSpy = vi.spyOn(AttemptModel.prototype, "save");

    const job = {
      _id: jobId,
      type: "writing_feedback",
      status: "running",
      requestedBy: teacherId,
      targetRef: { kind: "attempt", id: attemptId },
      idempotencyKey: `writing_feedback:${attemptId.toString()}`,
      attempts: 1,
      runAfter: new Date(),
      progress: 0,
    } as unknown as IAiJob;

    const resultRef = await handleWritingFeedbackJob(job);

    expect(chatJsonSpy).toHaveBeenCalledTimes(2);
    expect(resultRef).toEqual({
      collection: AiWritingFeedbackModel.collection.name,
      id: feedbackId,
    });

    expect(persistedUpdate?.status).toBe("succeeded");
    expect(persistedUpdate?.overallWritingScore).toBe(6.5);
    const tasks = persistedUpdate?.tasks as Array<{
      task: number;
      taskBand: number;
      errors: Array<{ quote: string; start: number | null; end: number | null; unlocated?: boolean }>;
      bandUpRewrites: Array<{ quote: string; start: number | null; end: number | null }>;
    }>;
    expect(tasks).toHaveLength(2);
    expect(tasks[0].taskBand).toBe(6.0);
    expect(tasks[1].taskBand).toBe(6.5);
    expect(tasks[0].errors[0]).toMatchObject({ quote: "illustrate", start: 10, end: 20 });
    expect(tasks[0].errors[1]).toMatchObject({
      quote: "phrase not in essay",
      start: null,
      end: null,
      unlocated: true,
    });
    expect(tasks[0].bandUpRewrites[0]).toMatchObject({
      quote: "it risen fast",
      start: 49,
      end: 62,
    });
    expect(persistedUpdate?.usage).toEqual({
      inputTokens: 220,
      outputTokens: 420,
      costUsd: 0.0022,
    });

    // Invariant I1: NEVER mutate WritingReview or Attempt.scores
    expect(reviewUpdateSpy).not.toHaveBeenCalled();
    expect(reviewCreateSpy).not.toHaveBeenCalled();
    expect(attemptUpdateSpy).not.toHaveBeenCalled();
    expect(attemptSaveSpy).not.toHaveBeenCalled();
  });

  it("registers writing_feedback handler on AiJobWorker", async () => {
    const worker = new AiJobWorker({ concurrency: 1, maxAttempts: 1 });
    const registerSpy = vi.spyOn(worker, "registerHandler");
    registerWritingFeedbackHandler(worker);
    expect(registerSpy).toHaveBeenCalledWith("writing_feedback", handleWritingFeedbackJob);

    const feedbackUpdateSpy = vi
      .spyOn(AiWritingFeedbackModel, "updateOne")
      .mockResolvedValue({ acknowledged: true } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    const jobDoc = {
      _id: jobId,
      type: "writing_feedback",
      status: "running",
      requestedBy: teacherId,
      targetRef: { kind: "attempt", id: attemptId },
      idempotencyKey: "k",
      attempts: 1,
      runAfter: new Date(),
      lockedUntil: new Date(Date.now() + 60_000),
      progress: 0,
    } as unknown as IAiJob;

    vi.spyOn(AiJobModel, "findOneAndUpdate").mockImplementation((async (
      _filter: unknown,
      update: { $set?: Record<string, unknown> }
    ) => ({
      ...jobDoc,
      ...(update.$set ?? {}),
    })) as never);

    await worker.processJob(jobDoc);

    // Handler ran (marked running, attempted to load AttemptModel, then worker failJob synced failed)
    expect(feedbackUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "running", jobId }),
      })
    );
    expect(feedbackUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "failed", jobId }),
      })
    );
  });

  it("defers AiWritingFeedback failed transition on retryable error until maxAttempts is exhausted (AI-SPK-06)", async () => {
    const worker = new AiJobWorker({ concurrency: 1, maxAttempts: 2 });
    registerWritingFeedbackHandler(worker);

    const feedbackUpdateSpy = vi
      .spyOn(AiWritingFeedbackModel, "updateOne")
      .mockResolvedValue({ acknowledged: true } as never);
    vi.spyOn(AttemptModel, "findById").mockImplementation((() => ({
      lean: vi.fn().mockResolvedValue({
        _id: attemptId,
        examId,
        studentId,
        status: "submitted",
        answers: [],
        resultDetails: [
          {
            questionId: q2Id,
            groupType: "writing_task_2",
            skill: "writing",
            prompt: "Discuss both views.",
            studentAnswer: "Some people agree while others disagree with this viewpoint in society.",
          },
        ],
      }),
    })) as never);
    vi.spyOn(ExamModel, "findById").mockImplementation((() => ({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({ _id: examId, sections: [] }),
      }),
    })) as never);
    vi.spyOn(aiJsonModule, "chatJson").mockRejectedValue(
      new AiProviderError("Upstream 503", { retryable: true, upstreamStatus: 503 })
    );

    const storedJob = {
      _id: jobId,
      type: "writing_feedback",
      status: "running",
      requestedBy: teacherId,
      targetRef: { kind: "attempt", id: attemptId },
      idempotencyKey: "k-retry",
      attempts: 1,
      runAfter: new Date(),
      lockedUntil: new Date(Date.now() + 60_000),
      progress: 0,
    } as unknown as IAiJob;

    vi.spyOn(AiJobModel, "findOneAndUpdate").mockImplementation((async (
      _filter: unknown,
      update: { $set?: Record<string, unknown> }
    ) => {
      if (update.$set) Object.assign(storedJob, update.$set);
      return { ...storedJob } as never;
    }) as never);

    // Attempt 1 of 2: job is requeued, feedback stays non-failed
    await worker.processJob({ ...storedJob } as unknown as IAiJob);
    expect(storedJob.status).toBe("queued");
    expect(
      feedbackUpdateSpy.mock.calls.some(
        (call) => (call[1] as { $set?: { status?: string } })?.$set?.status === "failed"
      )
    ).toBe(false);

    // Attempt 2 of 2: job fails permanently and failAiJobTarget marks feedback failed
    storedJob.status = "running";
    storedJob.attempts = 2;
    storedJob.lockedUntil = new Date(Date.now() + 60_000);
    await worker.processJob({ ...storedJob } as unknown as IAiJob);
    expect(storedJob.status).toBe("failed");
    expect(feedbackUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "failed", jobId }),
      })
    );
  });
});

describe("ai-feedback HTTP routes", () => {
  let server: Server;
  let baseUrl: string;
  const originalAiEnabled = env.AI_FEATURES_ENABLED;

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
    env.AI_FEATURES_ENABLED = true;
    invalidateAuthUserCache();
  });

  afterEach(() => {
    env.AI_FEATURES_ENABLED = originalAiEnabled;
  });

  it("mounts /api/ai-feedback/writing and returns 202 on valid POST", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const jobId = new mongoose.Types.ObjectId();
    const sessionId = "sess-ai-1";
    const user = {
      _id: studentId,
      email: "student@example.com",
      role: "student",
      status: "active",
      tokenVersion: 0,
      activeSessionId: sessionId,
    } as unknown as IUser;

    vi.spyOn(UserModel, "findById").mockImplementation((() => ({
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(user) as Promise<IUser> & { lean: () => Promise<IUser> };
        res.lean = vi.fn().mockResolvedValue(user);
        return res;
      }),
    })) as never);

    vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        status: "submitted",
        examId: { _id: new mongoose.Types.ObjectId() },
        assignmentId: null,
        resultDetails: [
          {
            questionId: new mongoose.Types.ObjectId(),
            groupType: "writing_task_2",
            skill: "writing",
            studentAnswer: Array.from({ length: 25 }, (_, i) => `word${i}`).join(" "),
            prompt: "Prompt",
          },
        ],
      }),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockResolvedValueOnce({
      id: jobId.toString(),
      type: "writing_feedback",
      status: "queued",
      progress: 0,
      attempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.spyOn(AiWritingFeedbackModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(AiWritingFeedbackModel, "updateOne").mockResolvedValueOnce({
      acknowledged: true,
    } as never);
    vi.spyOn(aiQuotaService, "getUsage").mockResolvedValueOnce({
      items: {
        writing_feedback: {
          tier: "PRO",
          daily: { used: 1, limit: 10 },
          monthly: { used: 1, limit: 150 },
          resetAt: new Date(),
        },
      } as never,
    });

    const token = signAccessToken(user, sessionId);
    const res = await fetch(`${baseUrl}/api/ai-feedback/writing`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ attemptId: attemptId.toString() }),
    });

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      success: boolean;
      data: { jobId: string; status: string };
    };
    expect(body.success).toBe(true);
    expect(body.data.jobId).toBe(jobId.toString());
    expect(body.data.status).toBe("queued");
  });
});
