import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError, ForbiddenError, ServiceUnavailableError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { AiSpeakingFeedbackModel } from "../ai-feedback/ai-speaking-feedback.model.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
import { ExamImportJobModel } from "../exam-import/exam-import-job.model.js";
import { AiJobModel, type IAiJob } from "./ai-job.model.js";
import { AiJobWorker } from "./ai-job.worker.js";
import { AiProviderError } from "./openrouter.client.js";
import {
  cancelAiJob,
  enqueueAiJob,
  getAiHealth,
  getAiJobForUser,
  getUsageReport,
  updateSettings,
} from "./ai-gateway.service.js";
import { UpdateAiSettingsSchema } from "./ai-gateway.validation.js";
import type { AiQuotaService } from "./ai-quota.service.js";
import { AiSettingsModel, ensureDefaultAiSettings } from "./ai-settings.model.js";
import { AiUsageLogModel } from "./ai-usage-log.model.js";

interface StoredJob {
  _id: mongoose.Types.ObjectId;
  type: "writing_feedback" | "speaking_feedback" | "exam_import_parse";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  requestedBy: mongoose.Types.ObjectId;
  targetRef: { kind: "attempt" | "import_job"; id: mongoose.Types.ObjectId };
  idempotencyKey: string;
  quotaReservationId?: string;
  attempts: number;
  runAfter: Date;
  lockedUntil?: Date;
  resultRef?: { collection: string; id: mongoose.Types.ObjectId };
  error?: { code: string; message: string };
  startedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

function installInMemoryJobStore(initial: StoredJob[] = []) {
  const jobs = new Map<string, StoredJob>(initial.map((j) => [j._id.toString(), j]));

  function matches(job: StoredJob, filter: Record<string, unknown>): boolean {
    if (filter._id && job._id.toString() !== String(filter._id)) return false;
    if (typeof filter.attempts === "number" && job.attempts !== filter.attempts) return false;
    if (filter.lockedUntil && typeof filter.lockedUntil === "object") {
      const gte = (filter.lockedUntil as { $gte?: Date }).$gte;
      if (gte && (!job.lockedUntil || job.lockedUntil < gte)) return false;
    }
    if (filter.status) {
      if (typeof filter.status === "string" && job.status !== filter.status) return false;
      if (typeof filter.status === "object" && "$in" in (filter.status as object)) {
        const list = (filter.status as { $in: string[] }).$in;
        if (!list.includes(job.status)) return false;
      }
    }
    if (filter.idempotencyKey && job.idempotencyKey !== filter.idempotencyKey) return false;
    if (Array.isArray(filter.$or)) {
      const orMatched = filter.$or.some((branch: Record<string, unknown>) => {
        if (branch.status === "queued" && job.status === "queued") {
          const lte = (branch.runAfter as { $lte?: Date })?.$lte;
          return !lte || job.runAfter <= lte;
        }
        if (branch.status === "running" && job.status === "running") {
          const lt = (branch.lockedUntil as { $lt?: Date })?.$lt;
          return Boolean(job.lockedUntil && lt && job.lockedUntil < lt);
        }
        return false;
      });
      if (!orMatched) return false;
    }
    return true;
  }

  vi.spyOn(AiJobModel, "findOneAndUpdate").mockImplementation((async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>
  ) => {
    const candidates = [...jobs.values()]
      .filter((j) => matches(j, filter))
      .sort((a, b) => a.runAfter.getTime() - b.runAfter.getTime());

    const target = candidates[0];
    if (!target) return null;

    const set = (update.$set ?? {}) as Partial<StoredJob>;
    const inc = (update.$inc ?? {}) as { attempts?: number };
    const unset = (update.$unset ?? {}) as Record<string, unknown>;
    const maxFields = (update.$max ?? {}) as { lockedUntil?: Date };

    Object.assign(target, set);
    if (maxFields.lockedUntil) {
      if (!target.lockedUntil || maxFields.lockedUntil > target.lockedUntil) {
        target.lockedUntil = maxFields.lockedUntil;
      }
    }
    if (inc.attempts) target.attempts += inc.attempts;
    for (const key of Object.keys(unset)) {
      delete (target as unknown as Record<string, unknown>)[key];
    }
    target.updatedAt = new Date();
    return { ...target } as never;
  }) as never);

  vi.spyOn(AiJobModel, "findOne").mockImplementation(((filter: Record<string, unknown>) => {
    const found = [...jobs.values()].find((j) => matches(j, filter)) ?? null;
    return {
      lean: vi.fn().mockResolvedValue(found ? { ...found } : null),
      then: (resolve: (v: unknown) => void) => resolve(found ? { ...found } : null),
    } as never;
  }) as never);

  vi.spyOn(AiJobModel, "create").mockImplementation((async (doc: Partial<StoredJob>) => {
    const activeDup = [...jobs.values()].find(
      (j) =>
        j.idempotencyKey === doc.idempotencyKey &&
        (j.status === "queued" || j.status === "running")
    );
    if (activeDup) {
      const err = new Error("E11000 duplicate key error") as Error & { code: number };
      err.code = 11000;
      throw err;
    }
    const created: StoredJob = {
      _id: new mongoose.Types.ObjectId(),
      type: doc.type ?? "writing_feedback",
      status: "queued",
      requestedBy: doc.requestedBy ?? new mongoose.Types.ObjectId(),
      targetRef: doc.targetRef ?? { kind: "attempt", id: new mongoose.Types.ObjectId() },
      idempotencyKey: doc.idempotencyKey ?? "idem-1",
      quotaReservationId: doc.quotaReservationId,
      attempts: 0,
      runAfter: doc.runAfter ?? new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    jobs.set(created._id.toString(), created);
    return created as never;
  }) as never);

  return jobs;
}

describe("AiJobWorker", () => {
  let quotaService: {
    reserve: ReturnType<typeof vi.fn>;
    commit: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    quotaService = {
      reserve: vi.fn().mockResolvedValue({ reservationId: "res-1" }),
      commit: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows only 1 worker to claim a queued job when 2 workers race", async () => {
    const jobId = new mongoose.Types.ObjectId();
    const resultId = new mongoose.Types.ObjectId();
    const jobs = installInMemoryJobStore([
      {
        _id: jobId,
        type: "writing_feedback",
        status: "queued",
        requestedBy: new mongoose.Types.ObjectId(),
        targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
        idempotencyKey: "k1",
        quotaReservationId: "res-1",
        attempts: 0,
        runAfter: new Date(Date.now() - 1000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const handler = vi.fn().mockResolvedValue({ collection: "writing_ai_reviews", id: resultId });
    const w1 = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      concurrency: 1,
      maxAttempts: 3,
    });
    const w2 = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      concurrency: 1,
      maxAttempts: 3,
    });
    w1.registerHandler("writing_feedback", handler);
    w2.registerHandler("writing_feedback", handler);

    await Promise.all([w1.tick(), w2.tick()]);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(jobs.get(jobId.toString())?.status).toBe("succeeded");
    expect(quotaService.commit).toHaveBeenCalledWith("res-1");
    expect(quotaService.release).not.toHaveBeenCalled();
  });

  it("reclaims stale running job with expired lockedUntil", async () => {
    const jobId = new mongoose.Types.ObjectId();
    const resultId = new mongoose.Types.ObjectId();
    const jobs = installInMemoryJobStore([
      {
        _id: jobId,
        type: "writing_feedback",
        status: "running",
        requestedBy: new mongoose.Types.ObjectId(),
        targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
        idempotencyKey: "k2",
        quotaReservationId: "res-stale",
        attempts: 1,
        runAfter: new Date(Date.now() - 60_000),
        lockedUntil: new Date(Date.now() - 10_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const handler = vi.fn().mockResolvedValue({ collection: "writing_ai_reviews", id: resultId });
    const worker = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      maxAttempts: 3,
    });
    worker.registerHandler("writing_feedback", handler);

    await worker.tick();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(jobs.get(jobId.toString())?.status).toBe("succeeded");
    expect(jobs.get(jobId.toString())?.attempts).toBe(2);
    expect(quotaService.commit).toHaveBeenCalledWith("res-stale");
  });

  it("re-queues retryable errors with exponential backoff and releases quota on final failure", async () => {
    const jobId = new mongoose.Types.ObjectId();
    const jobs = installInMemoryJobStore([
      {
        _id: jobId,
        type: "writing_feedback",
        status: "queued",
        requestedBy: new mongoose.Types.ObjectId(),
        targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
        idempotencyKey: "k3",
        quotaReservationId: "res-fail",
        attempts: 0,
        runAfter: new Date(Date.now() - 1000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const worker = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      maxAttempts: 2,
    });
    worker.registerHandler("writing_feedback", async (_job: IAiJob) => {
      throw new AiProviderError("Upstream 503", { retryable: true, upstreamStatus: 503 });
    });

    // Attempt 1: retryable -> back to queued with backoff
    await worker.tick();
    const afterAttempt1 = jobs.get(jobId.toString())!;
    expect(afterAttempt1.status).toBe("queued");
    expect(afterAttempt1.attempts).toBe(1);
    expect(afterAttempt1.runAfter.getTime()).toBeGreaterThan(Date.now());
    expect(quotaService.release).not.toHaveBeenCalled();

    // Fast-forward runAfter for Attempt 2 (maxAttempts = 2) -> terminal failed + release quota
    afterAttempt1.runAfter = new Date(Date.now() - 1000);
    await worker.tick();
    const afterAttempt2 = jobs.get(jobId.toString())!;
    expect(afterAttempt2.status).toBe("failed");
    expect(afterAttempt2.attempts).toBe(2);
    expect(quotaService.release).toHaveBeenCalledWith("res-fail");
    expect(quotaService.commit).not.toHaveBeenCalled();
  });

  it("immediately fails and releases quota on non-retryable errors (e.g. AI_INVALID_RESPONSE)", async () => {
    const jobId = new mongoose.Types.ObjectId();
    const jobs = installInMemoryJobStore([
      {
        _id: jobId,
        type: "writing_feedback",
        status: "queued",
        requestedBy: new mongoose.Types.ObjectId(),
        targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
        idempotencyKey: "k4",
        quotaReservationId: "res-perm",
        attempts: 0,
        runAfter: new Date(Date.now() - 1000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const worker = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      maxAttempts: 3,
    });
    worker.registerHandler("writing_feedback", async () => {
      throw new ServiceUnavailableError("AI_INVALID_RESPONSE", "Bad JSON");
    });

    await worker.tick();
    expect(jobs.get(jobId.toString())?.status).toBe("failed");
    expect(quotaService.release).toHaveBeenCalledWith("res-perm");
  });

  it("rejects duplicate idempotencyKey while queued/running with 409 AI_JOB_IN_PROGRESS without consuming a 2nd quota slot", async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const targetId = new mongoose.Types.ObjectId().toString();
    installInMemoryJobStore();

    const first = await enqueueAiJob(
      {
        type: "writing_feedback",
        feature: "writing_feedback",
        requestedBy: userId,
        targetRef: { kind: "attempt", id: targetId },
        idempotencyKey: "same-key",
      },
      quotaService as unknown as AiQuotaService
    );
    expect(first.status).toBe("queued");
    expect(quotaService.reserve).toHaveBeenCalledTimes(1);

    await expect(
      enqueueAiJob(
        {
          type: "writing_feedback",
          feature: "writing_feedback",
          requestedBy: userId,
          targetRef: { kind: "attempt", id: targetId },
          idempotencyKey: "same-key",
        },
        quotaService as unknown as AiQuotaService
      )
    ).rejects.toBeInstanceOf(ConflictError);

    expect(quotaService.reserve).toHaveBeenCalledTimes(1);
  });

  it("syncs AiSpeakingFeedback, AiWritingFeedback, and ExamImportJob to failed when AiJob exhausts maxAttempts", async () => {
    const userId = new mongoose.Types.ObjectId();
    const writingAttemptId = new mongoose.Types.ObjectId();
    const speakingAttemptId = new mongoose.Types.ObjectId();
    const importJobId = new mongoose.Types.ObjectId();

    const wJobId = new mongoose.Types.ObjectId();
    const sJobId = new mongoose.Types.ObjectId();
    const iJobId = new mongoose.Types.ObjectId();

    installInMemoryJobStore([
      {
        _id: wJobId,
        type: "writing_feedback",
        status: "queued",
        requestedBy: userId,
        targetRef: { kind: "attempt", id: writingAttemptId },
        idempotencyKey: `writing_feedback:${writingAttemptId.toString()}`,
        quotaReservationId: "res-w",
        attempts: 0,
        runAfter: new Date(Date.now() - 1000),
        createdAt: new Date(1000),
        updatedAt: new Date(1000),
      },
      {
        _id: sJobId,
        type: "speaking_feedback",
        status: "queued",
        requestedBy: userId,
        targetRef: { kind: "attempt", id: speakingAttemptId },
        idempotencyKey: `speaking_feedback:${speakingAttemptId.toString()}`,
        quotaReservationId: "res-s",
        attempts: 0,
        runAfter: new Date(Date.now() - 1000),
        createdAt: new Date(2000),
        updatedAt: new Date(2000),
      },
      {
        _id: iJobId,
        type: "exam_import_parse",
        status: "queued",
        requestedBy: userId,
        targetRef: { kind: "import_job", id: importJobId },
        idempotencyKey: `exam_import:${importJobId.toString()}:attempt:2`,
        quotaReservationId: "res-i",
        attempts: 0,
        runAfter: new Date(Date.now() - 1000),
        createdAt: new Date(3000),
        updatedAt: new Date(3000),
      },
    ]);

    const writingUpdateSpy = vi
      .spyOn(AiWritingFeedbackModel, "updateOne")
      .mockResolvedValue({ acknowledged: true } as never);
    const speakingUpdateSpy = vi
      .spyOn(AiSpeakingFeedbackModel, "updateOne")
      .mockResolvedValue({ acknowledged: true } as never);
    const importUpdateSpy = vi
      .spyOn(ExamImportJobModel, "updateOne")
      .mockResolvedValue({ acknowledged: true } as never);

    const worker = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      concurrency: 1,
      maxAttempts: 1,
    });
    const failFn = async () => {
      throw new ServiceUnavailableError("AI_INVALID_RESPONSE", "Permanent failure");
    };
    worker.registerHandler("writing_feedback", failFn);
    worker.registerHandler("speaking_feedback", failFn);
    worker.registerHandler("exam_import_parse", failFn);

    await worker.tick();
    await worker.tick();
    await worker.tick();

    expect(writingUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: writingAttemptId }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "failed", jobId: wJobId }),
      })
    );
    expect(speakingUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: speakingAttemptId }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "failed", jobId: sJobId }),
      })
    );
    expect(importUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: importJobId,
        $or: expect.arrayContaining([
          expect.objectContaining({ status: "uploaded", attemptCount: 2 }),
        ]),
      }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "failed", aiJobId: iJobId }),
      })
    );
  });

  it("prevents stale worker (attempts mismatch) from overwriting reclaimed job or releasing new quota, and detects lease loss", async () => {
    const jobId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId();
    const resultId = new mongoose.Types.ObjectId();

    const jobs = installInMemoryJobStore([
      {
        _id: jobId,
        type: "writing_feedback",
        status: "running",
        requestedBy: userId,
        targetRef: { kind: "attempt", id: attemptId },
        idempotencyKey: "k-fenced",
        quotaReservationId: "res-fenced",
        attempts: 1,
        runAfter: new Date(Date.now() - 60_000),
        lockedUntil: new Date(Date.now() - 10_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const staleJobCopy = { ...jobs.get(jobId.toString())! } as unknown as IAiJob;
    let releaseStaleHandler!: () => void;
    const stalePaused = new Promise<void>((resolve) => {
      releaseStaleHandler = resolve;
    });
    let staleLeaseError: unknown = null;

    const staleWorker = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      maxAttempts: 3,
    });
    staleWorker.registerHandler("writing_feedback", async (_job, run) => {
      await stalePaused;
      try {
        await run.ensureLease();
      } catch (err) {
        staleLeaseError = err;
        throw err;
      }
    });

    const staleRunPromise = staleWorker.processJob(staleJobCopy);

    const reclaimWorker = new AiJobWorker({
      quotaService: quotaService as unknown as AiQuotaService,
      maxAttempts: 3,
    });
    reclaimWorker.registerHandler("writing_feedback", async (_job, run) => {
      await run.ensureLease();
      return { collection: "aiwritingfeedbacks", id: resultId };
    });

    await reclaimWorker.tick();
    expect(jobs.get(jobId.toString())?.status).toBe("succeeded");
    expect(jobs.get(jobId.toString())?.attempts).toBe(2);
    expect(quotaService.commit).toHaveBeenCalledTimes(1);
    expect(quotaService.commit).toHaveBeenCalledWith("res-fenced");

    const writingUpdateSpy = vi.spyOn(AiWritingFeedbackModel, "updateOne");
    releaseStaleHandler();
    await staleRunPromise;

    expect(staleLeaseError).toBeInstanceOf(Error);
    expect((staleLeaseError as Error).message).toContain("lease lost");
    // Reclaimed job state & quota reservation must remain untouched
    expect(jobs.get(jobId.toString())?.status).toBe("succeeded");
    expect(jobs.get(jobId.toString())?.attempts).toBe(2);
    expect(quotaService.release).not.toHaveBeenCalled();
    expect(quotaService.commit).toHaveBeenCalledTimes(1);
    expect(writingUpdateSpy).not.toHaveBeenCalled();
  });
});

describe("ai-gateway service & validation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ensureDefaultAiSettings handles E11000 race idempotently", async () => {
    const err = new Error("dup") as Error & { code: number };
    err.code = 11000;
    const seeded = { _id: "global", models: { text: "deepseek/deepseek-chat" } };

    vi.spyOn(AiSettingsModel, "findOneAndUpdate").mockReturnValueOnce({
      lean: vi.fn().mockRejectedValueOnce(err),
    } as never);
    vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(seeded),
    } as never);

    const result = await ensureDefaultAiSettings();
    expect(result).toEqual(seeded);
  });

  it("UpdateAiSettingsSchema accepts partial fields and rejects guidelines > 20000 chars", () => {
    const ok = UpdateAiSettingsSchema.safeParse({
      body: {
        freeTierPolicy: { writingAccess: "pro_only" },
        guidelines: { writing_feedback: { text: "Chấm kỹ Task Response" } },
      },
    });
    expect(ok.success).toBe(true);

    const tooLong = UpdateAiSettingsSchema.safeParse({
      body: {
        guidelines: { writing_feedback: { text: "a".repeat(20_001) } },
      },
    });
    expect(tooLong.success).toBe(false);
  });

  it("updateSettings increments guideline version only when text changes", async () => {
    const actorId = new mongoose.Types.ObjectId().toString();
    const current = {
      _id: "global",
      models: { text: "deepseek/deepseek-chat", vision: "v", audio: "a", stt: "s" },
      quotas: {
        FREE: {
          writing_feedback: { daily: 2, monthly: 20 },
          speaking_feedback: { daily: 2, monthly: 20 },
          dictionary_ai: { daily: 0, monthly: 0 },
          exam_import: { daily: 0, monthly: 0 },
        },
        PRO: {
          writing_feedback: { daily: 10, monthly: 150 },
          speaking_feedback: { daily: 10, monthly: 150 },
          dictionary_ai: { daily: 100, monthly: 1500 },
          exam_import: { daily: 0, monthly: 0 },
        },
        staff: { unlimited: true },
      },
      guidelines: {
        writing_feedback: { text: "v1 text", version: 1 },
      },
      featureToggles: {
        writing_feedback: true,
        speaking_feedback: true,
        dictionary_ai: true,
        exam_import: true,
      },
      freeTierPolicy: { writingAccess: "limited_free", speakingAccess: "limited_free" },
      updatedAt: new Date(),
    };

    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(current),
    } as never);
    const updateSpy = vi.spyOn(AiSettingsModel, "findOneAndUpdate").mockImplementation(((
      _filter: unknown,
      update: { $set: Record<string, unknown> }
    ) => ({
      lean: vi.fn().mockResolvedValue({ ...current, ...update.$set }),
    })) as never);

    const same = await updateSettings(
      { guidelines: { writing_feedback: { text: "v1 text" } } },
      actorId
    );
    expect(same.guidelines.writing_feedback?.version).toBe(1);

    const changed = await updateSettings(
      { guidelines: { writing_feedback: { text: "v2 text" } } },
      actorId
    );
    expect(changed.guidelines.writing_feedback?.version).toBe(2);
    expect(updateSpy).toHaveBeenCalledTimes(2);
  });

  it("getAiJobForUser enforces owner or admin RBAC", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const otherId = new mongoose.Types.ObjectId();
    const job = {
      _id: new mongoose.Types.ObjectId(),
      type: "writing_feedback",
      status: "queued",
      requestedBy: ownerId,
      targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
      idempotencyKey: "k",
      attempts: 0,
      progress: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    vi.spyOn(AiJobModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(job),
    } as never);

    await expect(
      getAiJobForUser(job._id.toString(), { id: otherId.toString(), role: "student" })
    ).rejects.toBeInstanceOf(ForbiddenError);

    const asOwner = await getAiJobForUser(job._id.toString(), {
      id: ownerId.toString(),
      role: "student",
    });
    expect(asOwner.id).toBe(job._id.toString());

    const asAdmin = await getAiJobForUser(job._id.toString(), {
      id: otherId.toString(),
      role: "admin",
    });
    expect(asAdmin.id).toBe(job._id.toString());
  });

  it("cancelAiJob releases quota for active jobs and throws 409 when already finished", async () => {
    const jobId = new mongoose.Types.ObjectId();
    const quotaRelease = vi.fn().mockResolvedValue(undefined);
    const quotaMock = { release: quotaRelease } as unknown as AiQuotaService;

    vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({ _id: jobId, status: "succeeded" }),
    } as never);
    await expect(cancelAiJob(jobId.toString(), quotaMock)).rejects.toBeInstanceOf(ConflictError);

    vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({ _id: jobId, status: "queued" }),
    } as never);
    vi.spyOn(AiJobModel, "findOneAndUpdate").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: jobId,
        type: "writing_feedback",
        status: "cancelled",
        quotaReservationId: "res-cancel",
        attempts: 0,
        progress: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never);

    const cancelled = await cancelAiJob(jobId.toString(), quotaMock);
    expect(cancelled.status).toBe("cancelled");
    expect(quotaRelease).toHaveBeenCalledWith("res-cancel");

    // When targetRef is present, cancelAiJob also syncs the target document to failed
    const targetAttemptId = new mongoose.Types.ObjectId();
    const feedbackUpdateSpy = vi
      .spyOn(AiWritingFeedbackModel, "updateOne")
      .mockResolvedValueOnce({ acknowledged: true } as never);
    vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({ _id: jobId, status: "running" }),
    } as never);
    vi.spyOn(AiJobModel, "findOneAndUpdate").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: jobId,
        type: "writing_feedback",
        status: "cancelled",
        requestedBy: new mongoose.Types.ObjectId(),
        targetRef: { kind: "attempt", id: targetAttemptId },
        quotaReservationId: "res-cancel-target",
        attempts: 1,
        progress: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never);

    const cancelledWithTarget = await cancelAiJob(jobId.toString(), quotaMock);
    expect(cancelledWithTarget.status).toBe("cancelled");
    expect(quotaRelease).toHaveBeenCalledWith("res-cancel-target");
    expect(feedbackUpdateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: targetAttemptId }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "failed", jobId }),
      })
    );
  });

  it("getUsageReport aggregates usage and getAiHealth summarizes worker counts", async () => {
    vi.spyOn(AiUsageLogModel, "aggregate").mockResolvedValueOnce([
      {
        _id: "2026-12-06",
        requests: 4,
        inputTokens: 1000,
        outputTokens: 200,
        costUsd: 0.0123,
        errorCount: 1,
      },
    ]);

    const report = await getUsageReport({
      from: "2026-12-01",
      to: "2026-12-06",
      groupBy: "day",
    });
    expect(report.totalCostUsd).toBe(0.0123);
    expect(report.rows[0].key).toBe("2026-12-06");

    vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: "global",
        lastOkAt: new Date("2026-12-06T10:00:00Z"),
      }),
    } as never);
    vi.spyOn(AiJobModel, "countDocuments")
      .mockResolvedValueOnce(3 as never)
      .mockResolvedValueOnce(1 as never);

    const prevWorkerEnabled = env.AI_WORKER_ENABLED;
    env.AI_WORKER_ENABLED = false;
    try {
      const health = await getAiHealth();
      expect(health.worker).toEqual({
        enabled: false,
        queued: 3,
        running: 1,
      });
      expect(health.lastOkAt).toEqual(new Date("2026-12-06T10:00:00Z"));
    } finally {
      env.AI_WORKER_ENABLED = prevWorkerEnabled;
    }
  });
});
