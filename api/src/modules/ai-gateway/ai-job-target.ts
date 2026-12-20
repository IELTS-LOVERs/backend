import mongoose from "mongoose";
import { ExamImportJobModel } from "../exam-import/exam-import-job.model.js";
import type { IAiJob, IAiJobError } from "./ai-job.model.js";

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

export async function failAiJobTarget(job: IAiJob, error: IAiJobError): Promise<void> {
  if (!job.targetRef?.id) return;

  if (job.type === "exam_import_parse" || job.type === "exam_import") {
    if (!isModelMethodAvailable(ExamImportJobModel.updateOne)) return;
    const attemptCount =
      typeof job.idempotencyKey === "string"
        ? /^exam_import:[^:]+:attempt:(\d+)$/.exec(job.idempotencyKey)?.[1]
        : undefined;
    await ExamImportJobModel.updateOne(
      {
        _id: job.targetRef.id,
        $or: [
          {
            aiJobId: job._id,
            status: {
              $in: ["uploaded" as const, "extracting" as const, "parsing" as const, "ready" as const],
            },
          },
          ...(attemptCount === undefined
            ? []
            : [{ status: "uploaded" as const, attemptCount: Number(attemptCount) }]),
        ],
      },
      { $set: { status: "failed" as const, aiJobId: job._id, error } }
    );
  }
}
