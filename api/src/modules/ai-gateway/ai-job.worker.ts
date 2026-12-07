import type { Types } from "mongoose";
import { AppError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { AiJobModel, type AiJobType, type IAiJob } from "./ai-job.model.js";
import { aiQuotaService, type AiQuotaService } from "./ai-quota.service.js";
import { AiProviderError } from "./openrouter.client.js";

export type AiJobHandlerResult = {
  collection: string;
  id: Types.ObjectId;
};

export type AiJobHandler = (job: IAiJob) => Promise<AiJobHandlerResult | void>;

export const DEFAULT_JOB_LOCK_MS = 5 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 1500;

const PERMANENT_ERROR_CODES = new Set([
  "AI_DISABLED",
  "AI_INVALID_RESPONSE",
  "VALIDATION_ERROR",
  "RECORDING_INVALID",
  "NOT_FOUND",
  "FORBIDDEN",
  "PREMIUM_REQUIRED",
]);

function classifyJobError(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
} {
  if (error instanceof AiProviderError) {
    return {
      code: error.errorCode,
      message: error.message,
      retryable: error.retryable,
    };
  }
  if (error instanceof AppError) {
    return {
      code: error.errorCode,
      message: error.message,
      retryable: !PERMANENT_ERROR_CODES.has(error.errorCode) && error.statusCode >= 500,
    };
  }
  return {
    code: "INTERNAL_SERVER_ERROR",
    message: "Lỗi xử lý tác vụ AI.",
    retryable: true,
  };
}

export class AiJobWorker {
  private readonly handlers = new Map<AiJobType, AiJobHandler>();
  private readonly quotaService: AiQuotaService;
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private readonly lockDurationMs: number;
  private readonly pollIntervalMs: number;
  private readonly activeJobs = new Set<Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(options?: {
    quotaService?: AiQuotaService;
    concurrency?: number;
    maxAttempts?: number;
    lockDurationMs?: number;
    pollIntervalMs?: number;
  }) {
    this.quotaService = options?.quotaService ?? aiQuotaService;
    this.concurrency = options?.concurrency ?? env.AI_WORKER_CONCURRENCY;
    this.maxAttempts = options?.maxAttempts ?? env.AI_JOB_MAX_ATTEMPTS;
    this.lockDurationMs = options?.lockDurationMs ?? DEFAULT_JOB_LOCK_MS;
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  registerHandler(type: AiJobType, handler: AiJobHandler): void {
    this.handlers.set(type, handler);
  }

  async claimNextJob(now: Date = new Date()): Promise<IAiJob | null> {
    const lockedUntil = new Date(now.getTime() + this.lockDurationMs);
    const claimed = await AiJobModel.findOneAndUpdate(
      {
        $or: [
          { status: "queued", runAfter: { $lte: now } },
          { status: "running", lockedUntil: { $lt: now } },
        ],
      },
      {
        $set: {
          status: "running",
          lockedUntil,
          startedAt: now,
        },
        $inc: { attempts: 1 },
      },
      {
        sort: { runAfter: 1, createdAt: 1 },
        returnDocument: "after",
      }
    );

    return claimed as IAiJob | null;
  }

  private async failJob(
    job: IAiJob,
    error: { code: string; message: string }
  ): Promise<void> {
    const updated = await AiJobModel.findOneAndUpdate(
      { _id: job._id, status: "running" },
      {
        $set: {
          status: "failed",
          error,
          finishedAt: new Date(),
        },
        $unset: { lockedUntil: 1 },
      },
      { returnDocument: "after" }
    );

    if (updated && job.quotaReservationId) {
      await this.quotaService.release(job.quotaReservationId);
    }

    logger.warn("ai.job.failed", {
      jobId: job._id.toString(),
      type: job.type,
      attempts: job.attempts,
      errorCode: error.code,
    });
  }

  async processJob(job: IAiJob): Promise<void> {
    if (job.attempts > this.maxAttempts) {
      await this.failJob(job, {
        code: "AI_PROVIDER_UNAVAILABLE",
        message: "Tác vụ AI đã vượt quá số lần thử lại.",
      });
      return;
    }

    const handler = this.handlers.get(job.type);
    if (!handler) {
      await this.failJob(job, {
        code: "VALIDATION_ERROR",
        message: `Chưa có bộ xử lý cho loại tác vụ ${job.type}.`,
      });
      return;
    }

    try {
      const resultRef = await handler(job);
      const updated = await AiJobModel.findOneAndUpdate(
        { _id: job._id, status: "running" },
        {
          $set: {
            status: "succeeded",
            progress: 100,
            ...(resultRef ? { resultRef } : {}),
            finishedAt: new Date(),
          },
          $unset: { lockedUntil: 1 },
        },
        { returnDocument: "after" }
      );

      if (updated) {
        if (job.quotaReservationId) {
          await this.quotaService.commit(job.quotaReservationId);
        }
        logger.info("ai.job.succeeded", {
          jobId: job._id.toString(),
          type: job.type,
          attempts: job.attempts,
        });
      } else if (job.quotaReservationId) {
        // Job was cancelled while handler was running
        await this.quotaService.release(job.quotaReservationId);
      }
    } catch (error: unknown) {
      const classified = classifyJobError(error);
      if (!classified.retryable || job.attempts >= this.maxAttempts) {
        await this.failJob(job, {
          code: classified.code,
          message: classified.message,
        });
        return;
      }

      const delayMs = Math.min(30_000, Math.pow(2, job.attempts) * 1000);
      await AiJobModel.findOneAndUpdate(
        { _id: job._id, status: "running" },
        {
          $set: {
            status: "queued",
            runAfter: new Date(Date.now() + delayMs),
            error: {
              code: classified.code,
              message: classified.message,
            },
          },
          $unset: { lockedUntil: 1 },
        },
        { returnDocument: "after" }
      );

      logger.warn("ai.job.requeued", {
        jobId: job._id.toString(),
        type: job.type,
        attempts: job.attempts,
        delayMs,
        errorCode: classified.code,
      });
    }
  }

  async tick(): Promise<number> {
    if (this.stopped) return 0;

    let started = 0;
    const launched: Promise<void>[] = [];

    while (!this.stopped && this.activeJobs.size < this.concurrency) {
      const job = await this.claimNextJob();
      if (!job) break;

      started += 1;
      const runPromise = this.processJob(job)
        .catch((err) => {
          logger.error("ai.job.unexpected_error", {
            jobId: job._id.toString(),
            message: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          this.activeJobs.delete(runPromise);
        });

      this.activeJobs.add(runPromise);
      launched.push(runPromise);
    }

    if (launched.length > 0) {
      await Promise.allSettled(launched);
    }

    return started;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    logger.info("ai.worker.started", {
      concurrency: this.concurrency,
      pollIntervalMs: this.pollIntervalMs,
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeJobs.size > 0) {
      await Promise.allSettled([...this.activeJobs]);
    }
    logger.info("ai.worker.stopped");
  }
}

export const defaultAiJobWorker = new AiJobWorker();
