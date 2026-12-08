import type { Server } from "node:http";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { connectDB, disconnectDB } from "./config/database.js";
import { ensureBucket } from "./config/minio.js";
import { logger } from "./common/utils/logger.js";
import {
  defaultAiJobWorker,
  ensureDefaultAiSettings,
} from "./modules/ai-gateway/index.js";
import { registerWritingFeedbackHandler } from "./modules/ai-feedback/writing-feedback.worker.js";
import { registerSpeakingFeedbackHandler } from "./modules/ai-feedback/speaking-feedback.worker.js";
import { registerExamImportHandler } from "./modules/exam-import/exam-import.worker.js";
import { ensureDefaultBillingPlans } from "./modules/billing/billing.seed.js";
import { registerCourseBillingHandlers } from "./modules/courses/course.service.js";
import {
  startSepayReconcileJob,
  stopSepayReconcileJob,
} from "./modules/billing/sepay-reconcile.job.js";

let httpServer: Server | null = null;
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("server.shutting_down", { signal });

  try {
    stopSepayReconcileJob();
    await defaultAiJobWorker.stop();
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer?.close(() => resolve());
      });
    }
    await disconnectDB();
    process.exit(0);
  } catch (error) {
    logger.error("server.shutdown_failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  }
}

async function bootstrap(): Promise<void> {
  await connectDB();

  try {
    await Promise.race([
      ensureBucket(env.MINIO_BUCKET),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("MinIO connection timed out (5s)")), 5000),
      ),
    ]);
  } catch (error) {
    logger.warn("minio.unavailable", {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  await ensureDefaultAiSettings();
  await ensureDefaultBillingPlans();
  registerCourseBillingHandlers();
  registerWritingFeedbackHandler();
  registerSpeakingFeedbackHandler();
  registerExamImportHandler();
  if (env.AI_WORKER_ENABLED) {
    defaultAiJobWorker.start();
  }
  startSepayReconcileJob();

  httpServer = app.listen(env.PORT, () => {
    logger.info("server.started", { url: `http://localhost:${env.PORT}` });
  });
}

bootstrap().catch((error) => {
  logger.error("server.start_failed", { error });
  process.exit(1);
});

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

process.on("unhandledRejection", (reason) => {
  logger.error("process.unhandled_rejection", { reason });
  process.exit(1);
});

process.on("uncaughtException", (error) => {
  logger.error("process.uncaught_exception", { error });
  process.exit(1);
});
