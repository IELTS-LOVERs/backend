import type { TeacherMode } from "../users/user.model.js";
import * as lifecycle from "./attempt-lifecycle.service.js";
import * as reporting from "./attempt-reporting.service.js";
import type { IAttempt } from "./attempt.model.js";
import type {
  AttemptExamResult,
  AttemptRecoveryResult,
  AttemptResult,
  AttemptReviewResult,
  AttemptRevisionResult,
  AutosaveResult,
  MyAttemptsResult,
  StartAttemptResult,
  SubmissionListResult,
  SubmitAttemptResult,
} from "./attempt.types.js";
import type { GetMyAttemptsQuery, ListSubmissionsQuery } from "./attempt.validation.js";

export * from "./attempt.types.js";
export * from "./attempt-candidate.builder.js";
export * from "./attempt-grading.js";

export async function startAttempt(
  studentId: string,
  examId: string,
  assignmentId?: string,
  practiceMode?: "free" | "premium",
  actor?: { role: string; accountTier?: "free" | "premium" },
  timerOptions?: {
    timerMode?: "default" | "unlimited" | "custom";
    customDurationMinutes?: number;
  }
): Promise<StartAttemptResult> {
  return lifecycle.startAttempt(
    studentId,
    examId,
    assignmentId,
    practiceMode,
    actor,
    timerOptions
  );
}

export async function finalizeAttempt(
  attempt: IAttempt,
  submittedAt: Date,
  message?: string,
  targetStatus: "submitted" | "expired" = "submitted"
): Promise<SubmitAttemptResult> {
  return lifecycle.finalizeAttempt(attempt, submittedAt, message, targetStatus);
}

export async function getAttemptForRecovery(
  attemptId: string,
  studentId: string
): Promise<AttemptRecoveryResult> {
  return lifecycle.getAttemptForRecovery(attemptId, studentId);
}

export async function getAttemptRevision(
  attemptId: string,
  studentId: string
): Promise<AttemptRevisionResult> {
  return lifecycle.getAttemptRevision(attemptId, studentId);
}

export async function getAttemptExam(
  attemptId: string,
  studentId: string
): Promise<AttemptExamResult> {
  return lifecycle.getAttemptExam(attemptId, studentId);
}

export async function autosaveAnswers(
  attemptId: string,
  studentId: string,
  answers: { questionId: string; value: string }[]
): Promise<AutosaveResult> {
  return lifecycle.autosaveAnswers(attemptId, studentId, answers);
}

export async function submitAttempt(
  attemptId: string,
  studentId: string
): Promise<SubmitAttemptResult> {
  return lifecycle.submitAttempt(attemptId, studentId);
}

export async function getAttemptResult(
  attemptId: string,
  currentUser: {
    id: string;
    role: string;
    accountTier?: "free" | "premium";
    teacherMode?: TeacherMode;
  }
): Promise<AttemptResult> {
  return reporting.getAttemptResult(attemptId, currentUser);
}

export async function getMyAttempts(
  studentId: string,
  query: GetMyAttemptsQuery
): Promise<MyAttemptsResult> {
  return reporting.getMyAttempts(studentId, query);
}

export async function getAttemptReview(
  attemptId: string,
  currentUser: {
    id: string;
    role: string;
    accountTier?: "free" | "premium";
    teacherMode?: TeacherMode;
  }
): Promise<AttemptReviewResult> {
  return reporting.getAttemptReview(attemptId, currentUser);
}

export async function listSubmissions(
  currentUser: { id: string; role: string; teacherMode?: TeacherMode },
  query: ListSubmissionsQuery
): Promise<SubmissionListResult> {
  return reporting.listSubmissions(currentUser, query);
}
