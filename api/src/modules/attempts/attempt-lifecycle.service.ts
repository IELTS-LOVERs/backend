import mongoose from "mongoose";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import { env } from "../../config/env.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { resolveBandScore } from "../../common/utils/band-conversion.js";
import { countExamPoints } from "../../common/utils/exam-points.util.js";
import { calculateOverallBand } from "../../common/utils/ielts-calculator.js";
import { logger } from "../../common/utils/logger.js";
import {
  maskHiddenAttemptFields,
  resolveHiddenAssignmentIdSetFromAttempts,
} from "./attempt-visibility.util.js";
import { AssignmentModel, type IAssignment } from "../assignments/assignment.model.js";
import { refreshAttemptRiskScore } from "../anti-cheat/attempt-risk.js";
import { ClassModel } from "../classes/class.model.js";
import {
  ExamModel,
  type ExamKind,
  type IBandConversion,
} from "../exams/exam.model.js";
import {
  buildCollectionPremiumMap,
  isExamPremiumForPractice,
} from "../practice/exam-tier.js";
import { UserModel } from "../users/user.model.js";
import { touchUserLastActive } from "../users/user-activity.js";
import {
  applyQuestionOrder,
  buildCandidateExam,
  collectCandidateQuestionIds,
  computeRemainingSeconds,
  examMediaPresignTtl,
  loadPopulatedExam,
  presignMediaMap,
  shuffleQuestionIds,
  toRawExamObject,
} from "./attempt-candidate.builder.js";
import {
  buildResultDetails,
  collectExamQuestionBuckets,
  gradeGroupedQuestionsDetailed,
  serializeScores,
} from "./attempt-grading.js";
import {
  AttemptModel,
  type IAttempt,
  type IAttemptScores,
} from "./attempt.model.js";
import type {
  AttemptExamResult,
  AttemptRecoveryResult,
  AttemptRevisionResult,
  AutosaveResult,
  CandidateExam,
  StartAttemptResult,
  SubmitAttemptResult,
} from "./attempt.types.js";

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: number }).code === 11000
  );
}

async function findOwnedAttempt(attemptId: string, studentId: string): Promise<IAttempt> {
  const attempt = await AttemptModel.findById(attemptId);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bài làm này."
    );
  }

  return attempt;
}

function serializeStartResult(
  attempt: IAttempt,
  exam: CandidateExam,
  revision: number
): StartAttemptResult {
  const isUnlimitedTime = Boolean(attempt.isUnlimitedTime);
  return {
    attemptId: attempt._id.toString(),
    examId: attempt.examId.toString(),
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    remainingSeconds: isUnlimitedTime
      ? 0
      : computeRemainingSeconds(attempt.expiresAt),
    ...(isUnlimitedTime ? { isUnlimitedTime: true } : {}),
    ...(attempt.customDurationMinutes !== undefined
      ? { customDurationMinutes: attempt.customDurationMinutes }
      : {}),
    status: attempt.status,
    exam,
    revision,
  };
}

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
  if (!/^[0-9a-fA-F]{24}$/.test(String(examId).trim())) {
    throw new BadRequestError("VALIDATION_ERROR", "ID đề thi không hợp lệ.");
  }
  if (assignmentId !== undefined && !/^[0-9a-fA-F]{24}$/.test(String(assignmentId).trim())) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài tập không hợp lệ.");
  }

  const exam = await ExamModel.findById(examId);

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  if (exam.status !== "published") {
    throw new BadRequestError("EXAM_NOT_PUBLISHED", "Đề thi chưa được xuất bản.");
  }

  if (exam.openAt && Date.now() < exam.openAt.getTime()) {
    throw new BadRequestError("EXAM_NOT_OPENED", "Đề thi chưa đến thời gian mở.");
  }

  if (exam.closeAt && Date.now() > exam.closeAt.getTime()) {
    throw new BadRequestError("EXAM_CLOSED", "Đề thi đã kết thúc thời gian làm bài.");
  }

  const isPractice = exam.kind === "practice";
  const examScoringMode: "band" | "raw" =
    isPractice ? "raw" : exam.scoringMode ?? "band";
  const bandConversionSnapshot: IBandConversion | undefined =
    !isPractice && examScoringMode === "band" ? exam.bandConversion : undefined;

  if (env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT && !assignmentId && !isPractice) {
    throw new BadRequestError(
      "ASSIGNMENT_REQUIRED",
      "Cần bắt đầu bài thi từ bài tập được giao."
    );
  }

  let effectivePracticeMode: "free" | "premium" | undefined =
    env.ENABLE_PREMIUM_TIERS && isPractice ? practiceMode : undefined;

  if (env.ENABLE_PREMIUM_TIERS && !assignmentId) {
    let examIsPremium = Boolean(exam.isPremium);
    if (!examIsPremium && exam.curriculum?.collectionName) {
      const colMap = await buildCollectionPremiumMap([exam.curriculum.collectionName]);
      examIsPremium = isExamPremiumForPractice(exam, colMap);
    }

    if (examIsPremium || (isPractice && practiceMode === "premium")) {
      let resolvedRole = actor?.role;
      let resolvedTier = actor?.accountTier;
      if (!resolvedRole || !resolvedTier) {
        const userDoc = await UserModel.findById(studentId)
          .select("role accountTier")
          .lean();
        resolvedRole = resolvedRole ?? userDoc?.role;
        resolvedTier = resolvedTier ?? userDoc?.accountTier ?? "free";
      }

      if (resolvedRole === "student" && resolvedTier !== "premium") {
        throw new ForbiddenError(
          "PREMIUM_REQUIRED",
          "Chế độ hoặc bộ đề này chỉ dành cho tài khoản Premium. Vui lòng liên hệ giáo viên để nâng cấp."
        );
      }
    }

    if (isPractice && !effectivePracticeMode && actor?.role === "student") {
      effectivePracticeMode = actor.accountTier === "premium" ? "premium" : "free";
    }
  }

  let assignmentDoc: IAssignment | null = null;

  if (assignmentId) {
    const assignment = await AssignmentModel.findById(assignmentId);

    if (!assignment) {
      throw new NotFoundError("Bài tập không tồn tại.");
    }

    if (assignment.status !== "active") {
      throw new BadRequestError("VALIDATION_ERROR", "Bài tập không còn hiệu lực.");
    }

    const completedAttempts = await AttemptModel.countDocuments({
      studentId,
      assignmentId,
      status: { $in: ["submitted", "expired"] },
    });

    if (completedAttempts >= (assignment.maxAttempts ?? 1)) {
      throw new BadRequestError(
        "ASSIGNMENT_MAX_ATTEMPTS_REACHED",
        "Bạn đã hoàn thành số lần làm bài tối đa của bài tập này."
      );
    }

    if (assignment.examId.toString() !== examId) {
      throw new BadRequestError("VALIDATION_ERROR", "Bài tập không khớp với đề thi yêu cầu.");
    }

    if (assignment.studentId && assignment.studentId.toString() !== studentId) {
      throw new ForbiddenError("FORBIDDEN", "Bài tập này không được phân bổ cho bạn.");
    }

    if (assignment.classId) {
      const isMember = await ClassModel.exists({
        _id: assignment.classId,
        students: new mongoose.Types.ObjectId(studentId),
      });
      if (!isMember) {
        throw new ForbiddenError("FORBIDDEN", "Bạn không phải thành viên của lớp được giao bài này.");
      }
    }

    if (assignment.deadline && Date.now() > assignment.deadline.getTime()) {
      throw new BadRequestError(
        "ASSIGNMENT_DEADLINE_PASSED",
        "Đã quá hạn nộp bài tập."
      );
    }

    assignmentDoc = assignment;
  }

  const isUnlimitedRequest =
    isPractice && !assignmentId && timerOptions?.timerMode === "unlimited";
  const customDurationMinutes =
    isPractice &&
    !assignmentId &&
    timerOptions?.timerMode === "custom" &&
    typeof timerOptions.customDurationMinutes === "number" &&
    Number.isFinite(timerOptions.customDurationMinutes)
      ? Math.max(1, Math.min(300, Math.round(timerOptions.customDurationMinutes)))
      : undefined;
  const effectiveDurationForPresign = isUnlimitedRequest
    ? Math.max(exam.durationMinutes, 24 * 60)
    : customDurationMinutes ?? exam.durationMinutes;

  const populatedExam = await loadPopulatedExam(examId);
  const mediaUrlMap = await presignMediaMap(
    populatedExam,
    examMediaPresignTtl(effectiveDurationForPresign)
  );
  const candidateExam = buildCandidateExam(populatedExam, mediaUrlMap);

  // FIX-12: when starting from an assignment, prefer the attempt already bound
  // to that assignment so multi-attempt accounting stays correct.
  let existingAttempt = assignmentId
    ? await AttemptModel.findOne({
        studentId,
        assignmentId,
        status: "in_progress",
      })
    : null;

  if (!existingAttempt) {
    existingAttempt = await AttemptModel.findOne({
      studentId,
      examId,
      status: "in_progress",
    });
  }

  if (existingAttempt?.isSubmitting) {
    throw new ConflictError(
      "SUBMISSION_IN_PROGRESS",
      "Bài làm trước đang được xử lý nộp, vui lòng thử lại sau giây lát."
    );
  }

  if (
    existingAttempt &&
    !existingAttempt.isUnlimitedTime &&
    existingAttempt.expiresAt &&
    existingAttempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000 <=
      Date.now()
  ) {
    await finalizeAttempt(
      existingAttempt,
      existingAttempt.expiresAt,
      "Bài thi đã được tự động nộp do hết thời gian làm bài.",
      "expired"
    );
    existingAttempt = null;

    if (assignmentDoc) {
      const updatedCompleted = await AttemptModel.countDocuments({
        studentId,
        assignmentId: assignmentDoc._id,
        status: { $in: ["submitted", "expired"] },
      });
      if (updatedCompleted >= (assignmentDoc.maxAttempts ?? 1)) {
        throw new BadRequestError(
          "ASSIGNMENT_MAX_ATTEMPTS_REACHED",
          "Bạn đã hoàn thành số lần làm bài tối đa của bài tập này."
        );
      }
    }
  }

  if (existingAttempt) {
    const existingAssignmentId = existingAttempt.assignmentId?.toString();
    if (existingAssignmentId && (!assignmentId || existingAssignmentId !== assignmentId)) {
      throw new ConflictError(
        "ATTEMPT_ASSIGNMENT_CONFLICT",
        "Bạn đang có một bài làm chưa nộp thuộc bài tập khác cho đề thi này."
      );
    }

    // Attach the assignment to a free attempt so this submission counts toward
    // the assignment's maxAttempts (only when the assignment was validated).
    if (assignmentDoc && !existingAttempt.assignmentId) {
      existingAttempt.assignmentId = assignmentDoc._id;
      await existingAttempt.save();
    }

    return serializeStartResult(
      existingAttempt,
      applyQuestionOrder(candidateExam, existingAttempt.questionOrder ?? []),
      populatedExam.contentRevision ?? 0
    );
  }

  const startedAt = new Date();
  const expiresAt = isUnlimitedRequest
    ? new Date(startedAt.getTime() + 365 * 24 * 3600 * 1000)
    : new Date(
        startedAt.getTime() +
          (customDurationMinutes ?? exam.durationMinutes) * 60 * 1000
      );
  const questionOrder = assignmentDoc?.shuffleQuestions
    ? shuffleQuestionIds(collectCandidateQuestionIds(candidateExam), startedAt.getTime())
    : [];

  const skills = [...new Set((populatedExam.sections ?? []).map((s) => s.skill))];
  let questionCount = 0;
  for (const s of populatedExam.sections ?? []) {
    if (s.skill === "writing") continue;
    for (const g of s.questionGroups ?? []) {
      questionCount += (g.questions ?? []).length;
    }
  }
  const totalPoints = countExamPoints(populatedExam);

  try {
    const attempt = await AttemptModel.create({
      examId: exam._id,
      studentId: new mongoose.Types.ObjectId(studentId),
      assignmentId: assignmentId ? new mongoose.Types.ObjectId(assignmentId) : undefined,
      startedAt,
      expiresAt,
      status: "in_progress",
      answers: [],
      scores: {},
      suspicious: false,
      questionOrder,
      examKind: (exam.kind ?? "mock") as ExamKind,
      ...(effectivePracticeMode ? { practiceMode: effectivePracticeMode } : {}),
      ...(isUnlimitedRequest ? { isUnlimitedTime: true } : {}),
      ...(customDurationMinutes !== undefined ? { customDurationMinutes } : {}),
      scoringMode: examScoringMode,
      bandConversionSnapshot,
      skills,
      questionCount,
      totalPoints,
    });

    return serializeStartResult(
      attempt,
      applyQuestionOrder(candidateExam, questionOrder),
      populatedExam.contentRevision ?? 0
    );
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const concurrentAttempt = await AttemptModel.findOne({
        studentId,
        examId,
        status: "in_progress",
      });

      if (concurrentAttempt?.isSubmitting) {
        throw new ConflictError(
          "SUBMISSION_IN_PROGRESS",
          "Bài làm trước đang được xử lý nộp, vui lòng thử lại sau giây lát."
        );
      }

      if (concurrentAttempt) {
        const existingAssignmentId = concurrentAttempt.assignmentId?.toString();
        if (
          existingAssignmentId &&
          (!assignmentId || existingAssignmentId !== assignmentId)
        ) {
          throw new ConflictError(
            "ATTEMPT_ASSIGNMENT_CONFLICT",
            "Bạn đang có một bài làm chưa nộp thuộc bài tập khác cho đề thi này."
          );
        }

        // Attach the assignment to a free attempt so this submission counts toward
        // the assignment's maxAttempts (only when the assignment was validated).
        if (assignmentDoc && !concurrentAttempt.assignmentId) {
          concurrentAttempt.assignmentId = assignmentDoc._id;
          await concurrentAttempt.save();
        }

        return serializeStartResult(
          concurrentAttempt,
          applyQuestionOrder(candidateExam, concurrentAttempt.questionOrder ?? []),
          populatedExam.contentRevision ?? 0
        );
      }
    }

    throw error;
  }
}

export async function finalizeAttempt(
  attempt: IAttempt,
  submittedAt: Date,
  message?: string,
  targetStatus: "submitted" | "expired" = "submitted"
): Promise<SubmitAttemptResult> {
  const [populatedExam, assignment] = await Promise.all([
    loadPopulatedExam(attempt.examId),
    attempt.assignmentId
      ? AssignmentModel.findById(attempt.assignmentId).select("deadline classId").lean()
      : null,
  ]);
  const isLateSubmission = assignment?.deadline
    ? submittedAt.getTime() > assignment.deadline.getTime()
    : undefined;
  const claimedAttempt = await AttemptModel.findOneAndUpdate(
    {
      _id: attempt._id,
      studentId: attempt.studentId,
      status: "in_progress",
      isSubmitting: { $ne: true },
    },
    { $set: { isSubmitting: true } },
    { new: true }
  );

  if (!claimedAttempt) {
    const current = await AttemptModel.findById(attempt._id);
    if (current && (current.status === "submitted" || current.status === "expired")) {
      attempt.status = current.status;
      attempt.submittedAt = current.submittedAt;
      attempt.scores = current.scores;
      return {
        attemptId: current._id.toString(),
        status: current.status,
        submittedAt: current.submittedAt ?? submittedAt,
        scores: serializeScores(current.scores ?? {}),
        ...(current.isLateSubmission !== undefined ? { isLateSubmission: current.isLateSubmission } : {}),
        ...(message ? { message } : {}),
      };
    }
    if (current?.isSubmitting) {
      throw new ConflictError(
        "SUBMISSION_IN_PROGRESS",
        "Bài thi đang được xử lý nộp, vui lòng thử lại sau giây lát."
      );
    }
    throw new BadRequestError("VALIDATION_ERROR", "Không thể nộp bài thi.");
  }

  const answersToGrade = claimedAttempt.answers ?? attempt.answers ?? [];

  try {
    const examObj = toRawExamObject(populatedExam);
    const {
      listeningGrouped,
      readingGrouped,
      hasListening,
      hasReading,
      hasWriting,
    } = collectExamQuestionBuckets(examObj);

    const existingScores = claimedAttempt.scores ?? attempt.scores ?? {};
    const scores: IAttemptScores = {
      listeningRaw: existingScores.listeningRaw,
      listeningBand: existingScores.listeningBand,
      readingRaw: existingScores.readingRaw,
      readingBand: existingScores.readingBand,
      writingTask1Band: existingScores.writingTask1Band,
      writingTask2Band: existingScores.writingTask2Band,
      writingBand: existingScores.writingBand,
      overallBand: existingScores.overallBand,
    };

    const examKind = (populatedExam.kind ?? "mock") as ExamKind;
    const scoringMode =
      examKind === "practice"
        ? "raw"
        : attempt.scoringMode ?? populatedExam.scoringMode ?? "band";
    const rawMode = scoringMode === "raw";
    const bandConversion =
      attempt.bandConversionSnapshot ?? populatedExam.bandConversion;

    // Freeze the result now: the live exam may be edited after submission.
    const snapshot = buildResultDetails(examObj, answersToGrade);

    let correctCount = 0;
    let wrongCount = 0;
    let blankCount = 0;

    if (hasListening) {
      const breakdown = gradeGroupedQuestionsDetailed(
        answersToGrade,
        listeningGrouped
      );
      scores.listeningRaw = breakdown.rawScore;
      correctCount += breakdown.correctCount;
      wrongCount += breakdown.wrongCount;
      blankCount += breakdown.blankCount;
      if (!rawMode) {
        scores.listeningBand = resolveBandScore(
          breakdown.rawScore,
          "listening",
          bandConversion
        );
      }
    }

    if (hasReading) {
      const breakdown = gradeGroupedQuestionsDetailed(
        answersToGrade,
        readingGrouped
      );
      scores.readingRaw = breakdown.rawScore;
      correctCount += breakdown.correctCount;
      wrongCount += breakdown.wrongCount;
      blankCount += breakdown.blankCount;
      if (!rawMode) {
        scores.readingBand = resolveBandScore(
          breakdown.rawScore,
          "reading",
          bandConversion
        );
      }
    }

    if (rawMode) {
      scores.listeningBand = undefined;
      scores.readingBand = undefined;
      scores.overallBand = undefined;
    } else if (!hasWriting && (hasListening || hasReading)) {
      scores.overallBand = calculateOverallBand({
        listening: scores.listeningBand,
        reading: scores.readingBand,
      });
    }

    const updatedAttempt = await AttemptModel.findOneAndUpdate(
      {
        _id: attempt._id,
        studentId: attempt.studentId,
        status: "in_progress",
        isSubmitting: true,
      },
      {
        $set: {
          status: targetStatus,
          isSubmitting: false,
          submittedAt,
          ...(isLateSubmission !== undefined ? { isLateSubmission } : {}),
          scores,
          correctCount,
          wrongCount,
          blankCount,
          resultDetails: snapshot.details,
          questionCount: snapshot.questionCount,
          totalPoints: snapshot.totalPoints,
        },
      },
      { returnDocument: "after" }
    );

    if (!updatedAttempt) {
      throw new BadRequestError("VALIDATION_ERROR", "Không thể nộp bài thi.");
    }

    attempt.answers = answersToGrade;
    attempt.status = targetStatus;
    attempt.isSubmitting = false;
    attempt.submittedAt = submittedAt;
    attempt.scores = updatedAttempt.scores;
    attempt.resultDetails = updatedAttempt.resultDetails;
    attempt.questionCount = updatedAttempt.questionCount;
    attempt.totalPoints = updatedAttempt.totalPoints;

    logger.info("attempt.finalized", {
      attemptId: updatedAttempt._id.toString(),
      studentId: attempt.studentId.toString(),
      status: targetStatus,
      expired: targetStatus === "expired",
    });
    void touchUserLastActive(attempt.studentId.toString());
    if (assignment?.classId && mongoose.connection.readyState === 1) {
      void ClassModel.updateOne({ _id: assignment.classId }, { $max: { lastActivityAt: submittedAt } }, { timestamps: false })
        .catch((error: unknown) => logger.warn("class.activity_update_failed", { message: String(error) }));
    }
    await refreshAttemptRiskScore(updatedAttempt, populatedExam.durationMinutes);

    return {
      attemptId: updatedAttempt._id.toString(),
      status: updatedAttempt.status,
      submittedAt,
      scores: serializeScores(updatedAttempt.scores ?? {}),
      ...(isLateSubmission !== undefined ? { isLateSubmission } : {}),
      ...(message ? { message } : {}),
    };
  } catch (error) {
    await AttemptModel.updateOne(
      {
        _id: attempt._id,
        studentId: attempt.studentId,
        status: "in_progress",
        isSubmitting: true,
      },
      { $set: { isSubmitting: false } }
    ).catch((rollbackError: unknown) => {
      logger.warn("attempt.submit_lock_rollback_failed", {
        attemptId: attempt._id.toString(),
        error:
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError),
      });
    });
    throw error;
  }
}

export async function getAttemptForRecovery(
  attemptId: string,
  studentId: string
): Promise<AttemptRecoveryResult> {
  const attempt = await findOwnedAttempt(attemptId, studentId);
  const populatedExam = await loadPopulatedExam(attempt.examId);
  const isUnlimitedTime = Boolean(attempt.isUnlimitedTime);

  const remainingSeconds = isUnlimitedTime
    ? 0
    : computeRemainingSeconds(attempt.expiresAt);

  if (!isUnlimitedTime && remainingSeconds <= 0 && attempt.status === "in_progress") {
    await finalizeAttempt(
      attempt,
      attempt.expiresAt,
      "Bài thi đã được tự động nộp do hết thời gian làm bài.",
      "expired"
    );
  }

  return {
    attemptId: attempt._id.toString(),
    status: attempt.status,
    startedAt: attempt.startedAt,
    remainingSeconds:
      !isUnlimitedTime && attempt.status === "in_progress" ? remainingSeconds : 0,
    ...(isUnlimitedTime ? { isUnlimitedTime: true } : {}),
    ...(attempt.customDurationMinutes !== undefined
      ? { customDurationMinutes: attempt.customDurationMinutes }
      : {}),
    answers: attempt.answers.map((answer) => ({
      questionId: answer.questionId.toString(),
      value: answer.value,
    })),
    exam: applyQuestionOrder(
      buildCandidateExam(
        populatedExam,
        await presignMediaMap(
          populatedExam,
          examMediaPresignTtl(
            isUnlimitedTime
              ? Math.max(populatedExam.durationMinutes, 24 * 60)
              : attempt.customDurationMinutes ?? populatedExam.durationMinutes
          )
        )
      ),
      attempt.questionOrder ?? []
    ),
    revision: populatedExam.contentRevision ?? 0,
  };
}

/**
 * Lightweight polling endpoint for students currently taking the exam.
 * Returns only the content version, so the client can avoid downloading the
 * full exam on every tick.
 */
export async function getAttemptRevision(
  attemptId: string,
  studentId: string
): Promise<AttemptRevisionResult> {
  const attempt = await findOwnedAttempt(attemptId, studentId);
  const exam = await ExamModel.findById(attempt.examId)
    .select("contentRevision")
    .lean();

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  const isUnlimitedTime = Boolean(attempt.isUnlimitedTime);
  return {
    revision: exam.contentRevision ?? 0,
    status: attempt.status,
    remainingSeconds:
      !isUnlimitedTime && attempt.status === "in_progress"
        ? computeRemainingSeconds(attempt.expiresAt)
        : 0,
    ...(isUnlimitedTime ? { isUnlimitedTime: true } : {}),
  };
}

/**
 * Return the current candidate exam content for an in-progress attempt.
 * Used by the live-sync hook when the revision changes.
 */
export async function getAttemptExam(
  attemptId: string,
  studentId: string
): Promise<AttemptExamResult> {
  const attempt = await findOwnedAttempt(attemptId, studentId);

  if (attempt.status !== "in_progress") {
    throw new BadRequestError(
      "EXAM_ALREADY_SUBMITTED",
      "Bài thi đã được nộp trước đó."
    );
  }

  const populatedExam = await loadPopulatedExam(attempt.examId);
  const isUnlimitedTime = Boolean(attempt.isUnlimitedTime);
  const mediaUrlMap = await presignMediaMap(
    populatedExam,
    examMediaPresignTtl(
      isUnlimitedTime
        ? Math.max(populatedExam.durationMinutes, 24 * 60)
        : attempt.customDurationMinutes ?? populatedExam.durationMinutes
    )
  );

  return {
    exam: applyQuestionOrder(
      buildCandidateExam(populatedExam, mediaUrlMap),
      attempt.questionOrder ?? []
    ),
    revision: populatedExam.contentRevision ?? 0,
    remainingSeconds: isUnlimitedTime
      ? 0
      : computeRemainingSeconds(attempt.expiresAt),
    ...(isUnlimitedTime ? { isUnlimitedTime: true } : {}),
    updatedAt: populatedExam.updatedAt,
  };
}

export async function autosaveAnswers(
  attemptId: string,
  studentId: string,
  answers: { questionId: string; value: string }[]
): Promise<AutosaveResult> {
  if (!/^[0-9a-fA-F]{24}$/.test(String(attemptId).trim())) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }

  const savedAt = new Date();
  const deduped = new Map<string, string>();
  for (const incoming of answers) {
    const qId = String(incoming.questionId ?? "").trim();
    if (!/^[0-9a-fA-F]{24}$/.test(qId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID câu hỏi không hợp lệ.");
    }
    deduped.set(qId, incoming.value ?? "");
  }

  if (deduped.size === 0) {
    const attempt = await findOwnedAttempt(attemptId, studentId);
    if (attempt.status !== "in_progress" || attempt.isSubmitting) {
      throw new BadRequestError("EXAM_ALREADY_SUBMITTED", "Bài thi đã được nộp trước đó.");
    }
    const isUnlimited = Boolean(attempt.isUnlimitedTime);
    const graceDeadline =
      attempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000;
    if (!isUnlimited && Date.now() > graceDeadline) {
      throw new ForbiddenError(
        "EXAM_EXPIRED",
        "Thời gian làm bài thi đã kết thúc. Không thể gửi thêm đáp án."
      );
    }
    return {
      savedCount: 0,
      serverRemainingSeconds: isUnlimited
        ? 0
        : computeRemainingSeconds(attempt.expiresAt),
      ...(isUnlimited ? { isUnlimitedTime: true } : {}),
    };
  }

  const incomingObjectIds = [...deduped.keys()].map(
    (qId) => new mongoose.Types.ObjectId(qId)
  );
  const incomingDocs = [...deduped.entries()].map(([qId, value]) => ({
    questionId: new mongoose.Types.ObjectId(qId),
    value,
    savedAt,
  }));
  const wordJumpExpression = {
    $let: {
      vars: {
        changes: {
          $map: {
            input: { $literal: incomingDocs }, as: "incoming",
            in: {
              $let: {
                vars: { previous: { $first: { $filter: {
                  input: { $ifNull: ["$answers", []] }, as: "stored",
                  cond: { $eq: ["$$stored.questionId", "$$incoming.questionId"] },
                } } } },
                in: {
                  questionId: "$$incoming.questionId", detectedAt: savedAt,
                  wordDelta: {
                    $cond: [
                      { $and: [
                        { $gte: ["$$previous.savedAt", new Date(savedAt.getTime() - 15_000)] },
                        { $lte: ["$$previous.savedAt", savedAt] },
                      ] },
                      { $subtract: [
                        { $size: { $regexFindAll: { input: "$$incoming.value", regex: "\\S+" } } },
                        { $size: { $regexFindAll: { input: { $ifNull: ["$$previous.value", ""] }, regex: "\\S+" } } },
                      ] },
                      0,
                    ],
                  },
                },
              },
            },
          },
        },
      },
      in: {
        $slice: [{ $concatArrays: [
          { $ifNull: ["$sameQuestionWordJumps", []] },
          { $filter: { input: "$$changes", as: "change", cond: { $gte: ["$$change.wordDelta", 25] } } },
        ] }, -50],
      },
    },
  };
  const graceCutoff = new Date(Date.now() - EXAM_GRACE_PERIOD_SECONDS * 1000);

  const updated = await AttemptModel.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(studentId),
      status: "in_progress",
      isSubmitting: { $ne: true },
      $or: [
        { isUnlimitedTime: true },
        { expiresAt: { $gte: graceCutoff } },
      ],
    },
    [
      {
        $set: {
          answers: {
            $concatArrays: [
              {
                $filter: {
                  input: { $ifNull: ["$answers", []] },
                  as: "a",
                  cond: { $not: { $in: ["$$a.questionId", incomingObjectIds] } },
                },
              },
              incomingDocs.map((answer) => answer.value.startsWith("$")
                ? { ...answer, value: { $literal: answer.value } }
                : answer),
            ],
          },
          sameQuestionWordJumps: {
            $cond: [
              { $in: ["writing", { $ifNull: ["$skills", []] }] },
              wordJumpExpression,
              "$sameQuestionWordJumps",
            ],
          },
        },
      },
    ],
    { new: true, updatePipeline: true, select: "expiresAt isUnlimitedTime" }
  );

  if (!updated) {
    const attempt = await findOwnedAttempt(attemptId, studentId);
    if (attempt.status !== "in_progress" || attempt.isSubmitting) {
      throw new BadRequestError("EXAM_ALREADY_SUBMITTED", "Bài thi đã được nộp trước đó.");
    }
    const graceDeadline =
      attempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000;
    if (!attempt.isUnlimitedTime && Date.now() > graceDeadline) {
      throw new ForbiddenError(
        "EXAM_EXPIRED",
        "Thời gian làm bài thi đã kết thúc. Không thể gửi thêm đáp án."
      );
    }
    throw new BadRequestError("VALIDATION_ERROR", "Không thể lưu đáp án.");
  }

  void touchUserLastActive(studentId);
  const isUnlimited = Boolean(updated.isUnlimitedTime);
  return {
    savedCount: deduped.size,
    serverRemainingSeconds: isUnlimited
      ? 0
      : computeRemainingSeconds(updated.expiresAt),
    ...(isUnlimited ? { isUnlimitedTime: true } : {}),
  };
}

export async function submitAttempt(
  attemptId: string,
  studentId: string
): Promise<SubmitAttemptResult> {
  const attempt = await findOwnedAttempt(attemptId, studentId);

  if (attempt.status !== "in_progress") {
    throw new BadRequestError("EXAM_ALREADY_SUBMITTED", "Bài thi đã được nộp trước đó.");
  }

  const graceDeadline = attempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000;
  const hidden = await resolveHiddenAssignmentIdSetFromAttempts([attempt]);
  const now = new Date();
  const result =
    !attempt.isUnlimitedTime && now.getTime() > graceDeadline
      ? await finalizeAttempt(
          attempt,
          attempt.expiresAt,
          "Bài thi đã được tự động nộp do hết thời gian làm bài.",
          "expired"
        )
      : await finalizeAttempt(attempt, now);
  return attempt.assignmentId && hidden.has(attempt.assignmentId.toString())
    ? maskHiddenAttemptFields(result)
    : result;
}
