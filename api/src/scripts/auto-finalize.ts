import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXAM_GRACE_PERIOD_SECONDS } from "../config/constants.js";
import { connectDB, disconnectDB } from "../config/database.js";
import { AttemptModel, type IAttempt } from "../modules/attempts/attempt.model.js";
import { finalizeAttempt } from "../modules/attempts/attempt.service.js";

export const STALE_SUBMIT_LOCK_MS = 5 * 60 * 1000;

export interface AutoFinalizeResult {
  staleLocksReleased: number;
  candidatesFound: number;
  finalized: number;
  failed: number;
}

async function iterateAttempts(
  query: unknown,
  onAttempt: (attempt: IAttempt) => Promise<void>
): Promise<void> {
  const cursorOwner = query as { cursor?: () => AsyncIterable<IAttempt> };
  if (typeof cursorOwner.cursor === "function") {
    for await (const attempt of cursorOwner.cursor()) {
      await onAttempt(attempt);
    }
    return;
  }

  const attempts = (await (query as Promise<IAttempt[]>)) ?? [];
  for (const attempt of attempts) {
    await onAttempt(attempt);
  }
}

export async function runAutoFinalize(options: {
  now?: number;
  staleLockMs?: number;
} = {}): Promise<AutoFinalizeResult> {
  const now = options.now ?? Date.now();
  const staleLockMs = options.staleLockMs ?? STALE_SUBMIT_LOCK_MS;
  const staleLockCutoff = new Date(now - staleLockMs);

  const staleResult = await AttemptModel.updateMany(
    {
      status: "in_progress",
      isSubmitting: true,
      updatedAt: { $lt: staleLockCutoff },
    },
    { $set: { isSubmitting: false } }
  );
  const staleLocksReleased = staleResult.modifiedCount ?? 0;

  const cutoff = new Date(now - EXAM_GRACE_PERIOD_SECONDS * 1000);
  let query: unknown = AttemptModel.find({
    status: "in_progress",
    expiresAt: { $lt: cutoff },
    isSubmitting: { $ne: true },
  });

  if (typeof (query as { select?: unknown }).select === "function") {
    query = (query as { select: (p: string) => unknown }).select(
      "_id examId studentId expiresAt scoringMode bandConversionSnapshot scores"
    );
  }
  if (typeof (query as { lean?: unknown }).lean === "function") {
    query = (query as { lean: () => unknown }).lean();
  }

  let candidatesFound = 0;
  let finalized = 0;
  let failed = 0;

  await iterateAttempts(query, async (attempt) => {
    candidatesFound += 1;
    try {
      await finalizeAttempt(
        attempt,
        attempt.expiresAt,
        "Bài thi đã được tự động nộp do hết thời gian làm bài.",
        "expired"
      );
      finalized += 1;
    } catch (error) {
      failed += 1;
      console.error(
        `[auto-finalize] Không thể chốt attempt ${attempt._id.toString()}:`,
        error
      );
    }
  });

  console.log(
    `[auto-finalize] Đã giải phóng ${staleLocksReleased} lock treo, chốt ${finalized}/${candidatesFound} bài làm hết giờ.`
  );

  return {
    staleLocksReleased,
    candidatesFound,
    finalized,
    failed,
  };
}

async function main(): Promise<void> {
  await connectDB();

  try {
    await runAutoFinalize();
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[auto-finalize] Thất bại:", error);
    process.exit(1);
  });
}
