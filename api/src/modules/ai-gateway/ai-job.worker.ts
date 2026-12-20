import mongoose, { type Types } from "mongoose";
import { AppError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { isAttemptScoreHiddenForStudent } from "../../common/utils/score-visibility.util.js";
import { env } from "../../config/env.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { AiJobModel, type AiJobType, type IAiJob } from "./ai-job.model.js";
import { failAiJobTarget } from "./ai-job-target.js";
import { aiQuotaService, type AiQuotaService } from "./ai-quota.service.js";
import { AiProviderError } from "./openrouter.client.js";
import { notifyUser } from "../notifications/notification.service.js";

export type AiJobHandlerResult = {
  collection: string;
  id: Types.ObjectId;
};

export interface AiJobRun {
  ensureLease: () => Promise<void>;
}

export type AiJobHandler = (job: IAiJob, run: AiJobRun) => Promise<AiJobHandlerResult | void>;

export const DEFAULT_JOB_LOCK_MS = 5 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 1500;

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

function ownedJob(job: IAiJob) {
  return { _id: job._id, status: "running" as const, attempts: job.attempts };
}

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
      ownedJob(job),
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

    if (!updated) return;
    await Promise.all([
      failAiJobTarget(job, error),
      job.quotaReservationId && this.quotaService.release(job.quotaReservationId),
    ]);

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

    let renewing: Promise<void> | null = null;
    const ensureLease = () => {
      if (renewing) return renewing;
      renewing = (async () => {
        if (!isModelMethodAvailable(AiJobModel.findOneAndUpdate)) return;
        const now = new Date();
        const lease = await AiJobModel.findOneAndUpdate(
          { ...ownedJob(job), lockedUntil: { $gte: now } },
          { $max: { lockedUntil: new Date(now.getTime() + this.lockDurationMs) } },
          { returnDocument: "after" }
        );
        if (!lease) throw new Error("Ai job lease lost.");
      })().finally(() => { renewing = null; });
      return renewing;
    };
    const heartbeat = setInterval(() => {
      void ensureLease().catch((error: unknown) => {
        logger.warn("ai.job.lease_renewal_failed", {
          jobId: job._id.toString(),
          attempts: job.attempts,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }, Math.max(1, Math.floor(this.lockDurationMs / 3)));
    heartbeat.unref?.();

    try {
      const resultRef = await handler(job, { ensureLease });
      const updated = await AiJobModel.findOneAndUpdate(
        ownedJob(job),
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
        if (job.type === "writing_feedback" || job.type === "speaking_feedback") {
          let suppressNotification = false;
          const canQueryAttempt =
            Boolean((AttemptModel.findById as { mock?: unknown })?.mock) ||
            (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db));
          if (canQueryAttempt) {
            try {
              const findQuery = AttemptModel.findById(job.targetRef.id);
              const populated =
                findQuery && typeof (findQuery as { populate?: unknown }).populate === "function"
                  ? (findQuery as { populate: (p: unknown) => unknown }).populate([
                      { path: "assignmentId", select: "showScoreAfterSubmit" },
                      { path: "examId", select: "purpose" },
                    ])
                  : findQuery;
              const attemptDoc = (
                populated && typeof (populated as { lean?: unknown }).lean === "function"
                  ? await (populated as { lean: () => Promise<Record<string, unknown> | null> }).lean()
                  : await (populated as Promise<Record<string, unknown> | null>)
              );
              const attemptStudentId =
                attemptDoc && attemptDoc.studentId
                  ? String(
                      (attemptDoc.studentId as { _id?: unknown })._id ?? attemptDoc.studentId
                    )
                  : null;
              if (attemptDoc && attemptStudentId === job.requestedBy.toString()) {
                suppressNotification = await isAttemptScoreHiddenForStudent(
                  attemptDoc as Parameters<typeof isAttemptScoreHiddenForStudent>[0]
                );
              }
            } catch {
              suppressNotification = false;
            }
          }
          if (!suppressNotification) {
            void notifyUser({
              userId: job.requestedBy,
              type: "ai_done",
              title:
                job.type === "writing_feedback"
                  ? "AI đã chấm xong bài Writing"
                  : "AI đã chấm xong bài Speaking",
              body: "Nhận xét và gợi ý cải thiện từ AI đã sẵn sàng.",
              linkUrl: `/student/results/${job.targetRef.id.toString()}`,
              metadata: {
                jobId: job._id.toString(),
                attemptId: job.targetRef.id.toString(),
                jobType: job.type,
              },
            });
          }
        } else if (job.type === "exam_import_parse") {
          void notifyUser({
            userId: job.requestedBy,
            type: "ai_done",
            title: "Nhập đề bằng AI đã hoàn tất",
            body: "Tài liệu đề thi đã được trích xuất và sẵn sàng kiểm duyệt.",
            linkUrl: `/teacher/materials/import/${job.targetRef.id.toString()}`,
            metadata: {
              jobId: job._id.toString(),
              importJobId: job.targetRef.id.toString(),
              jobType: job.type,
            },
          });
        }
        logger.info("ai.job.succeeded", {
          jobId: job._id.toString(),
          type: job.type,
          attempts: job.attempts,
        });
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
      const requeued = await AiJobModel.findOneAndUpdate(
        ownedJob(job),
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

      if (requeued) logger.warn("ai.job.requeued", {
        jobId: job._id.toString(),
        type: job.type,
        attempts: job.attempts,
        delayMs,
        errorCode: classified.code,
      });
    } finally {
      clearInterval(heartbeat);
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
