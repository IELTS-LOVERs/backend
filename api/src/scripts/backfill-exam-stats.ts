import path from "path";
import { fileURLToPath } from "url";
import type { Types } from "mongoose";
import { connectDB, disconnectDB } from "../config/database.js";
import { AttemptModel } from "../modules/attempts/attempt.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";

export interface BackfillExamStatsOptions {
  dryRun?: boolean;
}

export interface BackfillExamStatsResult {
  dryRun: boolean;
  examsChecked: number;
  examsUpdated: number;
  examsSkipped: number;
}

interface AggregatedExamStat {
  _id: Types.ObjectId;
  submittedAttemptCount: number;
  lastSubmittedAt?: Date;
}

interface LeanExamStatRow {
  _id: Types.ObjectId;
  stats?: {
    submittedAttemptCount?: number;
    lastSubmittedAt?: Date;
  };
}

export async function runBackfillExamStats(
  options: BackfillExamStatsOptions = {}
): Promise<BackfillExamStatsResult> {
  const dryRun = options.dryRun === true;
  console.log(`[backfill-exam-stats] Bắt đầu đồng bộ Exam.stats (dryRun=${dryRun})...`);

  const [rows, exams] = await Promise.all([
    AttemptModel.aggregate<AggregatedExamStat>([
      { $match: { status: { $in: ["submitted", "expired"] } } },
      {
        $group: {
          _id: "$examId",
          submittedAttemptCount: { $sum: 1 },
          lastSubmittedAt: { $max: { $ifNull: ["$submittedAt", "$updatedAt"] } },
        },
      },
    ]),
    ExamModel.find({}).select("_id stats").lean() as Promise<LeanExamStatRow[]>,
  ]);

  const statByExamId = new Map<string, AggregatedExamStat>();
  for (const row of rows) {
    if (row._id) {
      statByExamId.set(row._id.toString(), row);
    }
  }

  let examsUpdated = 0;
  let examsSkipped = 0;

  for (const exam of exams) {
    const agg = statByExamId.get(exam._id.toString());
    const nextCount = agg?.submittedAttemptCount ?? 0;
    const nextLastAt = agg?.lastSubmittedAt ? new Date(agg.lastSubmittedAt) : undefined;

    const existingCount = exam.stats?.submittedAttemptCount ?? 0;
    const existingLastMs = exam.stats?.lastSubmittedAt
      ? new Date(exam.stats.lastSubmittedAt).getTime()
      : undefined;
    const nextLastMs = nextLastAt ? nextLastAt.getTime() : undefined;

    const matchesExisting =
      exam.stats !== undefined &&
      existingCount === nextCount &&
      existingLastMs === nextLastMs;

    if (matchesExisting) {
      examsSkipped += 1;
      continue;
    }

    if (!dryRun) {
      const setPayload: Record<string, unknown> = {
        "stats.submittedAttemptCount": nextCount,
      };
      if (nextLastAt) {
        setPayload["stats.lastSubmittedAt"] = nextLastAt;
      }

      const updateDoc: Record<string, unknown> = { $set: setPayload };
      if (!nextLastAt && exam.stats?.lastSubmittedAt !== undefined) {
        updateDoc.$unset = { "stats.lastSubmittedAt": 1 };
      }

      await ExamModel.updateOne({ _id: exam._id }, updateDoc);
    }

    examsUpdated += 1;
  }

  console.log(
    `[backfill-exam-stats] Hoàn tất: ${examsUpdated} cập nhật, ${examsSkipped} bỏ qua (tổng: ${exams.length}).`
  );

  return {
    dryRun,
    examsChecked: exams.length,
    examsUpdated,
    examsSkipped,
  };
}

async function main(): Promise<void> {
  const dryRun =
    process.argv.includes("--dry-run") ||
    process.argv.includes("--dryRun") ||
    process.env.npm_config_dry_run === "true";

  await connectDB();
  try {
    await runBackfillExamStats({ dryRun });
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[backfill-exam-stats] Thất bại:", error);
    process.exit(1);
  });
}
