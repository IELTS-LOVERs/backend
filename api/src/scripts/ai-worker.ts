import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../common/utils/logger.js";
import { connectDB, disconnectDB } from "../config/database.js";
import {
  defaultAiJobWorker,
  ensureDefaultAiSettings,
  type AiJobWorker,
} from "../modules/ai-gateway/index.js";
import { registerWritingFeedbackHandler } from "../modules/ai-feedback/writing-feedback.worker.js";
import { registerSpeakingFeedbackHandler } from "../modules/ai-feedback/speaking-feedback.worker.js";
import { registerExamImportHandler } from "../modules/exam-import/exam-import.worker.js";

export async function startStandaloneAiWorker(
  worker: AiJobWorker = defaultAiJobWorker
): Promise<() => Promise<void>> {
  await connectDB();
  await ensureDefaultAiSettings();
  registerWritingFeedbackHandler(worker);
  registerSpeakingFeedbackHandler(worker);
  registerExamImportHandler(worker);
  worker.start();

  return async () => {
    await worker.stop();
    await disconnectDB();
  };
}

async function main(): Promise<void> {
  const shutdown = await startStandaloneAiWorker();

  const handleSignal = (signal: string) => {
    logger.info("ai.worker.signal", { signal });
    void shutdown()
      .then(() => process.exit(0))
      .catch((error) => {
        logger.error("ai.worker.shutdown_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      });
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[ai-worker] Thất bại:", error);
    process.exit(1);
  });
}
