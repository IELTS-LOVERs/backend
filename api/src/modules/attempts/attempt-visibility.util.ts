import type { Types } from "mongoose";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "./attempt.model.js";

export function isHiddenStudentAttempt(
  role: string,
  assignment: { showScoreAfterSubmit?: boolean } | null | undefined
): boolean {
  return role === "student" && assignment?.showScoreAfterSubmit === false;
}

export async function resolveHiddenAssignmentIdSetFromAttempts(
  attempts: ReadonlyArray<{ assignmentId?: Types.ObjectId | null }>
): Promise<Set<string>> {
  const ids = [...new Set(attempts.flatMap(({ assignmentId }) =>
    assignmentId ? [assignmentId.toString()] : []
  ))];
  if (ids.length === 0) return new Set();

  const hidden = await AssignmentModel.find({
    _id: { $in: ids },
    showScoreAfterSubmit: false,
  }).select("_id").lean();
  return new Set(hidden.map(({ _id }) => _id.toString()));
}

export async function resolveHiddenAssignmentIdsForStudent(studentId: string): Promise<string[]> {
  // The attempt links survive removal from the class roster.
  const assignmentIds = await AttemptModel.distinct("assignmentId", {
    studentId,
    assignmentId: { $ne: null },
  });
  return [...await resolveHiddenAssignmentIdSetFromAttempts(
    assignmentIds.map((assignmentId) => ({ assignmentId }))
  )];
}

export function maskHiddenAttemptFields<T extends object>(item: T) {
  return {
    ...item,
    showScore: false as const,
    scores: {},
    rawScore: undefined,
    percentage: undefined,
    correctCount: undefined,
    wrongCount: undefined,
    blankCount: undefined,
    bestPercentage: undefined,
    bestRawScore: undefined,
    latestWritingBand: undefined,
    bestWritingBand: undefined,
    nextHalfBandGaps: undefined,
    sectionBreakdown: undefined,
    pacingDiagnosis: undefined,
  };
}
