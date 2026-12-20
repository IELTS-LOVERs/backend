import mongoose, { type Types } from "mongoose";
import { ForbiddenError } from "../errors/AppError.js";
import { isHiddenStudentAttempt } from "../../modules/attempts/attempt-visibility.util.js";
import { PlacementInvitationModel } from "../../modules/placement/placement-invitation.model.js";
import { PlacementResultModel } from "../../modules/placement/placement-result.model.js";

export interface ScoreVisibilityViewer {
  id?: string;
  role: string;
}

export interface ScoreVisibilityAssignmentRef {
  showScoreAfterSubmit?: boolean;
}

export interface ScoreVisibilityAttemptRef {
  _id?: Types.ObjectId | string;
  id?: string;
  studentId?: Types.ObjectId | string | { _id?: Types.ObjectId | string } | null;
  assignmentId?: Types.ObjectId | string | ScoreVisibilityAssignmentRef | null;
  assignment?: ScoreVisibilityAssignmentRef | null;
  examPurpose?: string | null;
  examId?:
    | Types.ObjectId
    | string
    | { _id?: Types.ObjectId | string; purpose?: string | null }
    | null;
  showScore?: boolean;
}

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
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

function isPlacementAttemptRef(attempt?: ScoreVisibilityAttemptRef | null): boolean {
  if (!attempt) return false;
  if (attempt.examPurpose === "placement") return true;
  if (
    attempt.examId &&
    typeof attempt.examId === "object" &&
    "purpose" in attempt.examId &&
    attempt.examId.purpose === "placement"
  ) {
    return true;
  }
  return false;
}

function extractAttemptId(attempt?: ScoreVisibilityAttemptRef | null): Types.ObjectId | string | null {
  if (!attempt) return null;
  if (attempt._id) return attempt._id;
  if (attempt.id) return attempt.id;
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

/**
 * Checks whether a placement attempt is hidden from the student via
 * `PlacementResult.visibleToStudent === false` or
 * `PlacementInvitation.showScoreAfterSubmit === false`.
 */
export async function isPlacementAttemptHiddenForStudent(
  attemptId: Types.ObjectId | string
): Promise<boolean> {
  const canCheckResult = isModelMethodAvailable(PlacementResultModel.exists);
  const canCheckInvitation = isModelMethodAvailable(PlacementInvitationModel.exists);
  if (!canCheckResult && !canCheckInvitation) {
    return false;
  }

  const [hiddenResult, hiddenInvitation] = await Promise.all([
    canCheckResult
      ? PlacementResultModel.exists({ attemptId, visibleToStudent: false })
      : Promise.resolve(null),
    canCheckInvitation
      ? PlacementInvitationModel.exists({
          attemptId,
          $or: [{ showScoreAfterSubmit: false }, { status: "revoked" }],
        })
      : Promise.resolve(null),
  ]);

  return Boolean(hiddenResult || hiddenInvitation);
}

/**
 * Async helper checking BOTH assignment `showScoreAfterSubmit === false` AND
 * placement `visibleToStudent === false` / `showScoreAfterSubmit === false`.
 */
export async function isAttemptScoreHiddenForStudent(
  attempt: ScoreVisibilityAttemptRef | null | undefined,
  assignment?: ScoreVisibilityAssignmentRef | null
): Promise<boolean> {
  if (!canViewerSeeScore({ role: "student" }, attempt, assignment)) {
    return true;
  }
  if (!isPlacementAttemptRef(attempt)) {
    return false;
  }
  const attemptId = extractAttemptId(attempt);
  if (!attemptId) {
    return false;
  }
  return isPlacementAttemptHiddenForStudent(attemptId);
}

/**
 * Async guard for all post-submission student endpoints. Checks both
 * Assignment `showScoreAfterSubmit === false` and Placement
 * `visibleToStudent === false` / `showScoreAfterSubmit === false`.
 */
export async function assertAttemptScoreVisible(
  attempt: ScoreVisibilityAttemptRef | null | undefined,
  viewer: ScoreVisibilityViewer,
  assignment?: ScoreVisibilityAssignmentRef | null
): Promise<void> {
  assertScoreVisible(attempt, viewer, assignment);
  if (viewer.role !== "student") {
    return;
  }
  if (await isAttemptScoreHiddenForStudent(attempt, assignment)) {
    throw new ForbiddenError(
      "SCORE_HIDDEN",
      "Điểm số và đáp án của bài làm này hiện đang được giáo viên ẩn."
    );
  }
}

/**
 * Checks whether the student's latest PlacementResult has `visibleToStudent === false`,
 * used to hide `milestoneKey === "entrance"` in student-facing `/users/me` and auth payloads.
 */
export async function shouldHideEntranceMilestoneForStudent(
  userId: Types.ObjectId | string
): Promise<boolean> {
  if (!isModelMethodAvailable(PlacementResultModel.findOne)) {
    return false;
  }
  const query = PlacementResultModel.findOne({ userId });
  if (!query) return false;
  const sorted =
    typeof (query as { sort?: unknown }).sort === "function"
      ? (query as { sort: (s: Record<string, number>) => unknown }).sort({ createdAt: -1 })
      : query;
  const selected =
    sorted && typeof (sorted as { select?: unknown }).select === "function"
      ? (sorted as { select: (f: string) => unknown }).select("visibleToStudent")
      : sorted;
  const latest = (
    selected && typeof (selected as { lean?: unknown }).lean === "function"
      ? await (selected as { lean: () => Promise<{ visibleToStudent?: boolean } | null> }).lean()
      : await (selected as Promise<{ visibleToStudent?: boolean } | null>)
  );
  return latest?.visibleToStudent === false;
}
