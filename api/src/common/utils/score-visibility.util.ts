import type { Types } from "mongoose";
import { ForbiddenError } from "../errors/AppError.js";
import { isHiddenStudentAttempt } from "../../modules/attempts/attempt-visibility.util.js";

export interface ScoreVisibilityViewer {
  id?: string;
  role: string;
}

export interface ScoreVisibilityAssignmentRef {
  showScoreAfterSubmit?: boolean;
}

export interface ScoreVisibilityAttemptRef {
  studentId?: Types.ObjectId | string | { _id?: Types.ObjectId | string } | null;
  assignmentId?: Types.ObjectId | string | ScoreVisibilityAssignmentRef | null;
  assignment?: ScoreVisibilityAssignmentRef | null;
  showScore?: boolean;
}

function resolveAssignmentRef(
  attempt?: ScoreVisibilityAttemptRef | null,
  assignment?: ScoreVisibilityAssignmentRef | null
): ScoreVisibilityAssignmentRef | null | undefined {
  if (assignment !== undefined) {
    return assignment;
  }
  if (attempt?.assignment !== undefined) {
    return attempt.assignment;
  }
  const ref = attempt?.assignmentId;
  if (ref && typeof ref === "object" && "showScoreAfterSubmit" in ref) {
    return ref as ScoreVisibilityAssignmentRef;
  }
  return null;
}

/**
 * Returns true if the viewer is allowed to inspect scores, answers,
 * explanations, and post-submission learning resources for the attempt.
 */
export function canViewerSeeScore(
  viewer: ScoreVisibilityViewer,
  attempt?: ScoreVisibilityAttemptRef | null,
  assignment?: ScoreVisibilityAssignmentRef | null
): boolean {
  if (viewer.role === "student" && attempt?.showScore === false) {
    return false;
  }
  const resolvedAssignment = resolveAssignmentRef(attempt, assignment);
  return !isHiddenStudentAttempt(viewer.role, resolvedAssignment);
}

/**
 * Throws ForbiddenError("SCORE_HIDDEN") when a student attempts to access
 * score-dependent endpoints for an assignment with `showScoreAfterSubmit === false`.
 */
export function assertScoreVisible(
  attempt: ScoreVisibilityAttemptRef | null | undefined,
  viewer: ScoreVisibilityViewer,
  assignment?: ScoreVisibilityAssignmentRef | null
): void {
  if (!canViewerSeeScore(viewer, attempt, assignment)) {
    throw new ForbiddenError(
      "SCORE_HIDDEN",
      "Điểm số và đáp án của bài làm này hiện đang được giáo viên ẩn."
    );
  }
}
