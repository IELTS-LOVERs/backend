import type { Server } from "node:http";
import { Readable } from "node:stream";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import * as aiGatewayService from "../ai-gateway/ai-gateway.service.js";
import * as aiJsonModule from "../ai-gateway/ai-json.js";
import { AiJobModel, type IAiJob } from "../ai-gateway/ai-job.model.js";
import { AiJobWorker } from "../ai-gateway/ai-job.worker.js";
import { AiProviderError } from "../ai-gateway/openrouter.client.js";
import { aiQuotaService } from "../ai-gateway/ai-quota.service.js";
import { AiSettingsModel, buildDefaultAiSettings } from "../ai-gateway/ai-settings.model.js";
import * as sttAdapterModule from "../ai-gateway/stt.adapter.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { SpeakingRecordingModel } from "../speaking/speaking-recording.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { AiSpeakingFeedbackModel } from "./ai-speaking-feedback.model.js";
import {
  getSpeakingFeedback,
  requestSpeakingFeedback,
} from "./ai-speaking-feedback.service.js";
import {
  handleSpeakingFeedbackJob,
  registerSpeakingFeedbackHandler,
} from "./speaking-feedback.worker.js";

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

describe("ai-speaking-feedback.service", () => {
  const studentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();
  const originalAiEnabled = env.AI_FEATURES_ENABLED;
  const originalPremiumTiers = env.ENABLE_PREMIUM_TIERS;

  beforeEach(() => {
    env.AI_FEATURES_ENABLED = true;
    env.ENABLE_PREMIUM_TIERS = true;
    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    } as never);
  });

  afterEach(() => {
    env.AI_FEATURES_ENABLED = originalAiEnabled;
    env.ENABLE_PREMIUM_TIERS = originalPremiumTiers;
  });

  function makeSpeakingAttempt(overrides: Record<string, unknown> = {}) {
    return {
      _id: attemptId,
      studentId,
      status: "submitted",
      submittedAt: new Date(),
      examId: {
        _id: examId,
        title: "Speaking Practice",
        createdBy: teacherId,
        sections: [{ skill: "speaking", part: 1 }],
      },
      assignmentId: null,
      skills: ["speaking"],
      answers: [],
      resultDetails: [],
      ...overrides,
    };
  }

  it("rejects student with 403 SCORE_HIDDEN when showScoreAfterSubmit is false", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(
        makeSpeakingAttempt({
          assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        })
      ),
    } as never);

    await expect(
      requestSpeakingFeedback(
        { attemptId: attemptId.toString() },
        { id: studentId.toString(), role: "student" }
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "SCORE_HIDDEN",
    });

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(
        makeSpeakingAttempt({
          assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
        })
      ),
    } as never);

    await expect(
      getSpeakingFeedback(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "SCORE_HIDDEN",
    });
  });

  it("rejects with 409 RECORDING_INVALID when pending recordings exist within 10m post-submit unless force=true", async () => {
    const recentSubmittedAt = new Date(Date.now() - 2 * 60 * 1000);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeSpeakingAttempt({ submittedAt: recentSubmittedAt })),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);

    const enqueueSpy = vi.spyOn(aiGatewayService, "enqueueAiJob");

    await expect(
      requestSpeakingFeedback(
        { attemptId: attemptId.toString(), force: false },
        { id: studentId.toString(), role: "student" }
      )
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: "RECORDING_INVALID",
    });
    expect(enqueueSpy).not.toHaveBeenCalled();

    // force=true bypasses the 10-minute pending guard and enqueues
    const jobId = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeSpeakingAttempt({ submittedAt: recentSubmittedAt })),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(AiSpeakingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(AiSpeakingFeedbackModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      status: "queued",
    } as never);
    vi.spyOn(AiSpeakingFeedbackModel, "updateOne").mockResolvedValueOnce({
      acknowledged: true,
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockResolvedValueOnce({
      id: jobId.toString(),
      type: "speaking_feedback",
      status: "queued",
      progress: 0,
      attempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.spyOn(aiQuotaService, "getUsage").mockResolvedValueOnce({
      items: {
        speaking_feedback: {
          tier: "FREE",
          daily: { used: 1, limit: 2 },
          monthly: { used: 1, limit: 20 },
          resetAt: new Date(),
        },
      } as never,
    });

    const forced = await requestSpeakingFeedback(
      { attemptId: attemptId.toString(), force: true },
      { id: studentId.toString(), role: "student" }
    );
    expect(forced.jobId).toBe(jobId.toString());
    expect(forced.status).toBe("queued");
  });

  it("blocks free student with 403 PREMIUM_REQUIRED when freeTierPolicy.speakingAccess is pro_only", async () => {
    const proOnlySettings = buildDefaultAiSettings();
    proOnlySettings.freeTierPolicy.speakingAccess = "pro_only";
    vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(proOnlySettings),
    } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeSpeakingAttempt()),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: studentId,
          role: "student",
          accountTier: "free",
        }),
      }),
    } as never);

    await expect(
      requestSpeakingFeedback(
        { attemptId: attemptId.toString() },
        { id: studentId.toString(), role: "student" }
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "PREMIUM_REQUIRED",
    });
  });

  it("rejects with 503 AI_DISABLED when speaking_feedback toggle is false", async () => {
    const disabledSettings = buildDefaultAiSettings();
    disabledSettings.featureToggles.speaking_feedback = false;
    vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(disabledSettings),
    } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(makeSpeakingAttempt()),
    } as never);

    await expect(
      requestSpeakingFeedback(
        { attemptId: attemptId.toString() },
        { id: studentId.toString(), role: "student" }
      )
    ).rejects.toMatchObject({
      statusCode: 503,
      errorCode: "AI_DISABLED",
    });
  });
});

describe("speaking-feedback.worker", () => {
  const studentId = new mongoose.Types.ObjectId();
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();
  const q1Id = new mongoose.Types.ObjectId();
  const q2Id = new mongoose.Types.ObjectId();
  const rec1Id = new mongoose.Types.ObjectId();
  const rec2Id = new mongoose.Types.ObjectId();
  const media1Id = new mongoose.Types.ObjectId();
  const media2Id = new mongoose.Types.ObjectId();
  const jobId = new mongoose.Types.ObjectId();

  it("processes Step 1 (audio prosody + alignment + fluency) & Step 2 (speaking.feedback.v2), merges P server-side, and never mutates Attempt or SpeakingEvaluation", async () => {
    vi.spyOn(AiSpeakingFeedbackModel, "updateOne").mockResolvedValue({
      acknowledged: true,
    } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId,
        status: "submitted",
        scores: { listeningBand: 7.0 },
      }),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          sections: [
            {
              skill: "speaking",
              part: 1,
              questionGroups: [
                {
                  groupType: "speaking_part_1",
                  questions: [{ _id: q1Id, prompt: "Do you like reading books?" }],
                },
              ],
            },
            {
              skill: "speaking",
              part: 2,
              questionGroups: [
                {
                  groupType: "speaking_part_2",
                  config: { cueCard: "Describe a favorite book" },
                  questions: [{ _id: q2Id, prompt: "Describe a favorite book" }],
                },
              ],
            },
          ],
        }),
      }),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            _id: rec1Id,
            attemptId,
            questionId: q1Id,
            part: 1,
            take: 1,
            isSelected: true,
            status: "uploaded",
            mediaId: media1Id,
            mimeType: "audio/webm",
            durationMs: 12000,
            speechActivity: [
              { start: 0.5, end: 4.5 },
              { start: 7.0, end: 11.0 },
            ],
          },
          {
            _id: rec2Id,
            attemptId,
            questionId: q2Id,
            part: 2,
            take: 1,
            isSelected: true,
            status: "uploaded",
            mediaId: media2Id,
            mimeType: "audio/ogg",
            durationMs: 10000,
            speechActivity: [{ start: 0.2, end: 8.2 }],
          },
        ]),
      }),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: media1Id, key: "recordings/s/a/q1.webm", mimeType: "audio/webm" },
          { _id: media2Id, key: "recordings/s/a/q2.ogg", mimeType: "audio/ogg" },
        ]),
      }),
    } as never);

    vi.spyOn(minioClient, "getObject").mockImplementation(async () => {
      return Readable.from([Buffer.from("fake-audio-data")]) as never;
    });

    const settings = buildDefaultAiSettings();
    settings.guidelines = {
      speaking_feedback: { text: "Chú ý phát âm âm cuối /s/ và /t/.", version: 3 },
    };
    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(settings),
    } as never);

    const prosodySpy = vi
      .spyOn(sttAdapterModule, "analyzeAudioProsody")
      .mockResolvedValueOnce({
        transcript: {
          text: "Yes, um, I really enjoy reading novels.",
          segments: [{ start: 0.5, end: 4.5, text: "Yes, um, I really enjoy reading novels." }],
          hasNativeTimestamps: true,
        },
        pronunciationBand: 6.5,
        prosody: {
          intonationVi: "Ngữ điệu tự nhiên.",
          stressVi: "Nhấn đúng trọng âm.",
          endingSoundsVi: "Đôi chỗ nuốt âm cuối.",
          rhythmVi: "Nhịp đều.",
          overallPronunciationVi: "Phát âm rõ ràng.",
          audioIssues: [
            {
              quote: "novels",
              startSec: 3.8,
              issueType: "ending_sound",
              explanationVi: "Thiếu âm /z/ cuối từ.",
              tipVi: "Kéo nhẹ âm /z/ ở cuối.",
            },
          ],
        },
        model: "google/gemini-3.5-flash-lite",
        usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.001 },
      })
      .mockResolvedValueOnce({
        transcript: {
          text: "My favorite book is Harry Potter. It inspired me greatly.",
          segments: [
            { start: 0.2, end: 4.2, text: "My favorite book is Harry Potter." },
            { start: 4.2, end: 8.2, text: "It inspired me greatly." },
          ],
          hasNativeTimestamps: false,
        },
        pronunciationBand: 7.0,
        prosody: {
          intonationVi: "Lên xuống tốt.",
          stressVi: "Trọng âm câu ổn.",
          endingSoundsVi: "Âm cuối rõ hơn.",
          rhythmVi: "Mạch lạc.",
          overallPronunciationVi: "Rất dễ nghe.",
          audioIssues: [],
        },
        model: "google/gemini-3.5-flash-lite",
        usage: { inputTokens: 120, outputTokens: 60, costUsd: 0.0012 },
      });

    // Step 2: speaking.feedback.v2
    const chatJsonSpy = vi.spyOn(aiJsonModule, "chatJson").mockResolvedValueOnce({
      data: {
        criteria: { fc: 6.5, lr: 7.0, gra: 6.5 },
        criteriaComments: {
          fc: "Trôi chảy khá tốt.",
          lr: "Từ vựng phong phú.",
          gra: "Cấu trúc câu đa dạng.",
        },
        overallCommentVi: "Tổng thể bài nói tốt, cần chú ý âm cuối.",
        perQuestion: [
          {
            questionId: q1Id.toString(),
            strengths: ["Trả lời trực tiếp vào trọng tâm"],
            issues: [
              {
                quote: "really enjoy",
                category: "vocabulary",
                explanationVi: "Có thể dùng từ học thuật hơn.",
                better: "am particularly fond of",
              },
            ],
            improvedAnswer: "I am particularly fond of reading classic novels before bed.",
            improvedVocab: "Yes, I am an avid reader of classic novels.",
            improvedIdea: "Yes, I enjoy reading novels because they broaden my perspective.",
            upgradedVocabulary: [
              { word: "avid reader", ipa: "/ˈæv.ɪd ˈriː.dər/", meaningVi: "người ham đọc sách" },
            ],
          },
          {
            questionId: q2Id.toString(),
            strengths: ["Kể chuyện mạch lạc"],
            issues: [],
            improvedAnswer: "One book that left a lasting impression on me is Harry Potter.",
            improvedVocab: "My all-time favorite novel is Harry Potter, which deeply inspired me.",
            improvedIdea: "My favorite book is Harry Potter because of its themes of resilience.",
            upgradedVocabulary: [
              { word: "lasting impression", meaningVi: "ấn tượng sâu sắc" },
            ],
          },
        ],
      },
      model: "deepseek/deepseek-chat",
      usage: { promptTokens: 300, completionTokens: 250, costUsd: 0.002 },
      latencyMs: 400,
      repairsUsed: 0,
    });

    let savedSet: Record<string, unknown> | undefined;
    const feedbackId = new mongoose.Types.ObjectId();
    vi.spyOn(AiSpeakingFeedbackModel, "findOneAndUpdate").mockImplementationOnce(((_f: unknown, u: unknown) => {
      savedSet = (u as { $set: Record<string, unknown> }).$set;
      return Promise.resolve({ _id: feedbackId }) as never;
    }) as never);

    const attemptUpdateSpy = vi.spyOn(AttemptModel, "updateOne");
    const evalCreateSpy = vi.spyOn(SpeakingEvaluationModel, "create");
    const evalUpdateSpy = vi.spyOn(SpeakingEvaluationModel, "findOneAndUpdate");

    const job = {
      _id: jobId,
      type: "speaking_feedback",
      status: "running",
      requestedBy: teacherId,
      targetRef: { kind: "attempt", id: attemptId },
      idempotencyKey: `speaking_feedback:${attemptId.toString()}`,
      attempts: 1,
      runAfter: new Date(),
      progress: 0,
    } as unknown as IAiJob;

    const resultRef = await handleSpeakingFeedbackJob(job);

    expect(resultRef).toEqual({
      collection: AiSpeakingFeedbackModel.collection.name,
      id: feedbackId,
    });
    expect(prosodySpy).toHaveBeenCalledTimes(2);
    expect(chatJsonSpy).toHaveBeenCalledTimes(1);
    const chatCall = chatJsonSpy.mock.calls[0][0];
    expect(chatCall.promptKey).toBe("speaking.feedback.v2");
    expect(chatCall.system).toContain("Chú ý phát âm âm cuối /s/ và /t/.");

    expect(savedSet?.status).toBe("succeeded");
    expect(savedSet?.promptVersion).toBe("speaking.feedback.v2");
    expect(savedSet?.guidelineVersion).toBe(3);
    expect(savedSet?.audioModel).toBe("google/gemini-3.5-flash-lite");
    expect(savedSet?.model).toBe("deepseek/deepseek-chat");
    // avg(6.5, 7.0) = 6.75 -> roundIeltsBand(6.75) = 7.0
    expect(savedSet?.criteria).toEqual({ fc: 6.5, lr: 7.0, gra: 6.5, p: 7.0 });
    // avg(6.5, 7.0, 6.5, 7.0) = 6.75 -> 7.0
    expect(savedSet?.overallBand).toBe(7.0);

    const perQ = savedSet?.perQuestion as Array<Record<string, unknown>>;
    expect(perQ).toHaveLength(2);
    expect(perQ[0].improvedVocab).toBe("Yes, I am an avid reader of classic novels.");
    expect(perQ[0].improvedIdea).toBe(
      "Yes, I enjoy reading novels because they broaden my perspective."
    );
    expect(perQ[0].upgradedVocabulary).toHaveLength(1);
    expect((perQ[0].metrics as { longPauses: unknown[] }).longPauses).toHaveLength(1);

    // Must NEVER write to Attempt.scores or SpeakingEvaluationModel
    expect(attemptUpdateSpy).not.toHaveBeenCalled();
    expect(evalCreateSpy).not.toHaveBeenCalled();
    expect(evalUpdateSpy).not.toHaveBeenCalled();
  });

  it("registers speaking_feedback handler on AiJobWorker", async () => {
    const worker = new AiJobWorker({ concurrency: 1, maxAttempts: 1 });
    const registerSpy = vi.spyOn(worker, "registerHandler");
    registerSpeakingFeedbackHandler(worker);
    expect(registerSpy).toHaveBeenCalledWith("speaking_feedback", handleSpeakingFeedbackJob);

    const feedbackUpdateSpy = vi
      .spyOn(AiSpeakingFeedbackModel, "updateOne")
      .mockResolvedValue({ acknowledged: true } as never);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    const jobDoc = {
      _id: jobId,
      type: "speaking_feedback",
      status: "running",
      requestedBy: teacherId,
      targetRef: { kind: "attempt", id: attemptId },
      idempotencyKey: "spk",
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

  it("defers AiSpeakingFeedback failed transition on retryable error until maxAttempts is exhausted (AI-SPK-06)", async () => {
    const worker = new AiJobWorker({ concurrency: 1, maxAttempts: 2 });
    registerSpeakingFeedbackHandler(worker);

    const feedbackUpdateSpy = vi
      .spyOn(AiSpeakingFeedbackModel, "updateOne")
      .mockResolvedValue({ acknowledged: true } as never);
    vi.spyOn(AiSettingsModel, "findById").mockImplementation((() => ({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    })) as never);
    vi.spyOn(AttemptModel, "findById").mockImplementation((() => ({
      lean: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId,
        status: "submitted",
      }),
    })) as never);
    vi.spyOn(ExamModel, "findById").mockImplementation((() => ({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({ _id: examId, sections: [] }),
      }),
    })) as never);
    vi.spyOn(SpeakingRecordingModel, "find").mockImplementation((() => ({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          {
            _id: rec1Id,
            attemptId,
            questionId: q1Id,
            part: 1,
            take: 1,
            isSelected: true,
            status: "uploaded",
            mediaId: media1Id,
            mimeType: "audio/webm",
            durationMs: 8000,
          },
        ]),
      }),
    })) as never);
    vi.spyOn(MediaModel, "find").mockImplementation((() => ({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { _id: media1Id, key: "recordings/s/a/q1.webm", mimeType: "audio/webm" },
        ]),
      }),
    })) as never);
    vi.spyOn(minioClient, "getObject").mockImplementation(async () => {
      return Readable.from([Buffer.from("fake-audio")]) as never;
    });
    vi.spyOn(sttAdapterModule, "analyzeAudioProsody").mockRejectedValue(
      new AiProviderError("Rate limited 429", { retryable: true, upstreamStatus: 429 })
    );

    const storedJob = {
      _id: jobId,
      type: "speaking_feedback",
      status: "running",
      requestedBy: teacherId,
      targetRef: { kind: "attempt", id: attemptId },
      idempotencyKey: "spk-retry",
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

    // Attempt 1 of 2: job requeued, AiSpeakingFeedback is NOT marked failed
    await worker.processJob({ ...storedJob } as unknown as IAiJob);
    expect(storedJob.status).toBe("queued");
    expect(
      feedbackUpdateSpy.mock.calls.some(
        (call) => (call[1] as { $set?: { status?: string } })?.$set?.status === "failed"
      )
    ).toBe(false);

    // Attempt 2 of 2: job fails permanently and failAiJobTarget marks AiSpeakingFeedback failed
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

describe("ai-speaking-feedback HTTP routes", () => {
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

  it("mounts POST /api/ai-feedback/speaking (202) and GET /api/ai-feedback/speaking/:attemptId (200)", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const jobId = new mongoose.Types.ObjectId();
    const sessionId = "sess-spk-1";
    const user = {
      _id: studentId,
      email: "spk-student@example.com",
      role: "student",
      status: "active",
      accountTier: "premium",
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

    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    } as never);

    const attemptDoc = {
      _id: attemptId,
      studentId,
      status: "submitted",
      submittedAt: new Date(Date.now() - 60_000),
      examId: { _id: examId, title: "Speaking Test", sections: [{ skill: "speaking", part: 1 }] },
      assignmentId: null,
      skills: ["speaking"],
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue(attemptDoc),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(SpeakingRecordingModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(AiSpeakingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(AiSpeakingFeedbackModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      status: "queued",
    } as never);
    vi.spyOn(AiSpeakingFeedbackModel, "updateOne").mockResolvedValueOnce({
      acknowledged: true,
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockResolvedValueOnce({
      id: jobId.toString(),
      type: "speaking_feedback",
      status: "queued",
      progress: 0,
      attempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.spyOn(aiQuotaService, "getUsage").mockResolvedValueOnce({
      items: {
        speaking_feedback: {
          tier: "PRO",
          daily: { used: 1, limit: 10 },
          monthly: { used: 1, limit: 150 },
          resetAt: new Date(),
        },
      } as never,
    });

    const token = signAccessToken(user, sessionId);
    const postRes = await fetch(`${baseUrl}/api/ai-feedback/speaking`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ attemptId: attemptId.toString() }),
    });

    expect(postRes.status).toBe(202);
    const postJson = (await postRes.json()) as {
      success: boolean;
      data: { jobId: string; status: string };
    };
    expect(postJson.success).toBe(true);
    expect(postJson.data.jobId).toBe(jobId.toString());

    const fbId = new mongoose.Types.ObjectId();
    vi.spyOn(AiSpeakingFeedbackModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: fbId,
        attemptId,
        studentId,
        examId,
        requestedBy: studentId,
        status: "succeeded",
        promptVersion: "speaking.feedback.v2",
        perQuestion: [],
        criteria: { fc: 7, lr: 7, gra: 6.5, p: 7 },
        criteriaComments: { fc: "Tốt", lr: "Tốt", gra: "Ổn", p: "Rõ" },
        overallBand: 7.0,
        overallCommentVi: "Tốt",
        runCount: 1,
        jobId,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never);
    vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ _id: jobId, status: "succeeded" }),
      }),
    } as never);

    const getRes = await fetch(`${baseUrl}/api/ai-feedback/speaking/${attemptId.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      success: boolean;
      data: { feedback: { overallBand: number }; job: { id: string; status: string } };
    };
    expect(getJson.success).toBe(true);
    expect(getJson.data.feedback.overallBand).toBe(7.0);
    expect(getJson.data.job).toEqual({ id: jobId.toString(), status: "succeeded" });
  });
});
