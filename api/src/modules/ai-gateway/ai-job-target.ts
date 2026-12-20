import mongoose from "mongoose";
import { AiSpeakingFeedbackModel } from "../ai-feedback/ai-speaking-feedback.model.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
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

  const truncatedErrorMessage = error.message.slice(0, 1000);

  if (job.type === "speaking_feedback") {
    if (!isModelMethodAvailable(AiSpeakingFeedbackModel.updateOne)) return;
    await AiSpeakingFeedbackModel.updateOne(
      {
        attemptId: job.targetRef.id,
        $or: [
          {
            jobId: job._id,
            status: { $in: ["queued" as const, "running" as const, "succeeded" as const] },
          },
          ...(job.requestedBy
            ? [{ jobId: { $exists: false }, status: "queued" as const, requestedBy: job.requestedBy }]
            : []),
        ],
      },
      {
        $set: {
          status: "failed" as const,
          jobId: job._id,
          errorMessage: truncatedErrorMessage,
        },
      }
    );
  } else if (job.type === "writing_feedback") {
    if (!isModelMethodAvailable(AiWritingFeedbackModel.updateOne)) return;
    await AiWritingFeedbackModel.updateOne(
      {
        attemptId: job.targetRef.id,
        $or: [
          {
            jobId: job._id,
            status: { $in: ["queued" as const, "running" as const, "succeeded" as const] },
          },
          ...(job.requestedBy
            ? [{ jobId: { $exists: false }, status: "queued" as const, requestedBy: job.requestedBy }]
            : []),
        ],
      },
      {
        $set: {
          status: "failed" as const,
          jobId: job._id,
          errorMessage: truncatedErrorMessage,
        },
      }
    );
  } else if (job.type === "exam_import_parse" || job.type === "exam_import") {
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
