import mongoose, { type PipelineStage, type Types } from "mongoose";
import { ExamModel } from "../exams/exam.model.js";
import { AttemptModel, OUTCOME_EXCLUDED_REVIEW_STATUSES } from "./attempt.model.js";

const lookupExamBandMetadata: PipelineStage.Lookup = {
  $lookup: {
    from: ExamModel.collection.name,
    localField: "examId",
    foreignField: "_id",
    pipeline: [{ $project: { kind: 1, purpose: 1, scoringMode: 1 } }],
    as: "examBandMetadata",
  },
};

export const mockBandEligibilityStages: PipelineStage[] = [
  lookupExamBandMetadata,
  {
    $match: {
      examPurpose: { $ne: "placement" },
      "examBandMetadata.purpose": { $ne: "placement" },
      examKind: { $ne: "practice" },
      "examBandMetadata.kind": { $ne: "practice" },
      scoringMode: { $ne: "raw" },
      "examBandMetadata.scoringMode": { $ne: "raw" },
    },
  },
];

type AttemptBandRef = {
  examId?: unknown;
  examPurpose?: string;
  examKind?: string;
  scoringMode?: string;
};

export function countsTowardMockBand(attempt: AttemptBandRef): boolean {
  const exam = attempt.examId as { purpose?: string; kind?: string; scoringMode?: string } | null;
  return attempt.examPurpose !== "placement" && exam?.purpose !== "placement" &&
    attempt.examKind !== "practice" && exam?.kind !== "practice" &&
    attempt.scoringMode !== "raw" && exam?.scoringMode !== "raw";
}

export async function findNonBandSpeakingAttemptIds(
  studentIds: Types.ObjectId[]
): Promise<Types.ObjectId[]> {
  if (studentIds.length === 0 || mongoose.connection.readyState !== 1) return [];
  const excluded = await AttemptModel.aggregate<{ _id: Types.ObjectId }>([
    { $match: { studentId: { $in: studentIds } } },
    lookupExamBandMetadata,
    {
      $match: {
        $or: [
          { examPurpose: "placement" },
          { "examBandMetadata.purpose": "placement" },
          { examKind: "practice" },
          { "examBandMetadata.kind": "practice" },
          { scoringMode: "raw" },
          { "examBandMetadata.scoringMode": "raw" },
          { "antiCheatReview.status": { $in: OUTCOME_EXCLUDED_REVIEW_STATUSES } },
        ],
      },
    },
    { $project: { _id: 1 } },
  ]);
  return excluded.map((attempt) => attempt._id);
}
