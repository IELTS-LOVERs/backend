import mongoose, { type Types } from "mongoose";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import {
  assertTeacherCanViewAttempt,
  getTeacherAttemptScope,
} from "../../common/utils/attempt-access.util.js";
import { buildExamPartLabels } from "../../common/utils/attempt-summary.util.js";
import { resolveBandScore } from "../../common/utils/band-conversion.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { countExamPoints } from "../../common/utils/exam-points.util.js";
import { calculateOverallBand } from "../../common/utils/ielts-calculator.js";
import { logger } from "../../common/utils/logger.js";
import { AssignmentModel, type IAssignment } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel, type IExam } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import {
  buildCollectionPremiumMap,
  isExamPremiumForPractice,
} from "../practice/exam-tier.js";
import { UserModel } from "../users/user.model.js";
import "../questions/question.model.js";
import { env } from "../../config/env.js";
import {
  AttemptModel,
  type AttemptStatus,
  type IAttempt,
  type IAttemptScores,
} from "./attempt.model.js";
import type { ExamKind, IBandConversion } from "../exams/exam.model.js";
import type { GetMyAttemptsQuery, ListSubmissionsQuery } from "./attempt.validation.js";

export * from "./attempt.types.js";
export * from "./attempt-candidate.builder.js";
export * from "./attempt-grading.js";

import type {
  AttemptExamResult,
  AttemptRecoveryResult,
  AttemptResult,
  AttemptReviewResult,
  AttemptRevisionResult,
  AutosaveResult,
  CandidateExam,
  RawExamObject,
  ResultQuestionDetail,
  StartAttemptResult,
  SubmissionListItem,
  SubmissionListResult,
  SubmitAttemptResult,
} from "./attempt.types.js";

import {
  applyQuestionOrder,
  buildCandidateExam,
  collectCandidateQuestionIds,
  computeRemainingSeconds,
  examMediaPresignTtl,
  loadPopulatedExam,
  presignMediaMap,
  shuffleQuestionIds,
} from "./attempt-candidate.builder.js";

import {
  buildResultDetails,
  collectExamQuestionBuckets,
  gradeGroupedQuestionsDetailed,
  serializeScores,
} from "./attempt-grading.js";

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
  return {
    attemptId: attempt._id.toString(),
    examId: attempt.examId.toString(),
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    remainingSeconds: computeRemainingSeconds(attempt.expiresAt),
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
  actor?: { role: string; accountTier?: "free" | "premium" }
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
        const userQuery = UserModel.findById(studentId);
        const userDoc =
          typeof (userQuery as { select?: unknown }).select === "function"
            ? await (
                userQuery as {
                  select: (f: string) => Promise<{ role?: string; accountTier?: "free" | "premium" } | null>;
                }
              ).select("role accountTier")
            : await (userQuery as unknown as Promise<{ role?: string; accountTier?: "free" | "premium" } | null>);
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

  const populatedExam = await loadPopulatedExam(examId);
  const mediaUrlMap = await presignMediaMap(
    populatedExam,
    examMediaPresignTtl(exam.durationMinutes)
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
  const expiresAt = new Date(startedAt.getTime() + exam.durationMinutes * 60 * 1000);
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
  const populatedExam = await loadPopulatedExam(attempt.examId);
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
    const examObj = populatedExam.toObject() as unknown as RawExamObject;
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
          scores,
          correctCount,
          wrongCount,
          blankCount,
          resultDetails: snapshot.details,
          questionCount: snapshot.questionCount,
          totalPoints: snapshot.totalPoints,
        },
      },
      { new: true }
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

    return {
      attemptId: updatedAttempt._id.toString(),
      status: updatedAttempt.status,
      submittedAt,
      scores: serializeScores(updatedAttempt.scores ?? {}),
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
    ).catch(() => undefined);
    throw error;
  }
}

export async function getAttemptForRecovery(
  attemptId: string,
  studentId: string
): Promise<AttemptRecoveryResult> {
  const attempt = await findOwnedAttempt(attemptId, studentId);
  const populatedExam = await loadPopulatedExam(attempt.examId);

  const remainingSeconds = computeRemainingSeconds(attempt.expiresAt);

  if (remainingSeconds <= 0 && attempt.status === "in_progress") {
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
    remainingSeconds: attempt.status === "in_progress" ? remainingSeconds : 0,
    answers: attempt.answers.map((answer) => ({
      questionId: answer.questionId.toString(),
      value: answer.value,
    })),
    exam: applyQuestionOrder(
      buildCandidateExam(
        populatedExam,
        await presignMediaMap(
          populatedExam,
          examMediaPresignTtl(populatedExam.durationMinutes)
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
  const examQuery = ExamModel.findById(attempt.examId);
  const exam =
    typeof (examQuery as { select?: (f: string) => unknown }).select === "function"
      ? await (examQuery as { select: (f: string) => Promise<IExam | null> }).select("contentRevision")
      : await (examQuery as unknown as Promise<IExam | null>);

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  return {
    revision: exam.contentRevision ?? 0,
    status: attempt.status,
    remainingSeconds:
      attempt.status === "in_progress"
        ? computeRemainingSeconds(attempt.expiresAt)
        : 0,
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
  const mediaUrlMap = await presignMediaMap(
    populatedExam,
    examMediaPresignTtl(populatedExam.durationMinutes)
  );

  return {
    exam: applyQuestionOrder(
      buildCandidateExam(populatedExam, mediaUrlMap),
      attempt.questionOrder ?? []
    ),
    revision: populatedExam.contentRevision ?? 0,
    remainingSeconds: computeRemainingSeconds(attempt.expiresAt),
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
    const graceDeadline =
      attempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000;
    if (Date.now() > graceDeadline) {
      throw new ForbiddenError(
        "EXAM_EXPIRED",
        "Thời gian làm bài thi đã kết thúc. Không thể gửi thêm đáp án."
      );
    }
    return {
      savedCount: 0,
      serverRemainingSeconds: computeRemainingSeconds(attempt.expiresAt),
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
  const graceCutoff = new Date(Date.now() - EXAM_GRACE_PERIOD_SECONDS * 1000);

  const updated = await AttemptModel.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(studentId),
      status: "in_progress",
      isSubmitting: { $ne: true },
      expiresAt: { $gte: graceCutoff },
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
              incomingDocs,
            ],
          },
        },
      },
    ],
    { new: true, updatePipeline: true, select: "expiresAt" }
  );

  if (!updated) {
    const attempt = await findOwnedAttempt(attemptId, studentId);
    if (attempt.status !== "in_progress" || attempt.isSubmitting) {
      throw new BadRequestError("EXAM_ALREADY_SUBMITTED", "Bài thi đã được nộp trước đó.");
    }
    const graceDeadline =
      attempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000;
    if (Date.now() > graceDeadline) {
      throw new ForbiddenError(
        "EXAM_EXPIRED",
        "Thời gian làm bài thi đã kết thúc. Không thể gửi thêm đáp án."
      );
    }
    throw new BadRequestError("VALIDATION_ERROR", "Không thể lưu đáp án.");
  }

  return {
    savedCount: deduped.size,
    serverRemainingSeconds: computeRemainingSeconds(updated.expiresAt),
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

  if (Date.now() > graceDeadline) {
    return finalizeAttempt(
      attempt,
      attempt.expiresAt,
      "Bài thi đã được tự động nộp do hết thời gian làm bài.",
      "expired"
    );
  }

  return finalizeAttempt(attempt, new Date());
}

export function canAccessAttemptResult(
  attemptStudentId: string,
  user: { id: string; role: string }
): boolean {
  if (user.role === "admin" || user.role === "teacher") {
    return true;
  }
  return attemptStudentId === user.id;
}

async function assertCanViewSubmittedAttempt(
  attempt: IAttempt | null,
  currentUser: { id: string; role: string }
): Promise<{
  attempt: IAttempt;
  examIdRef: Types.ObjectId;
  assignment: { showScoreAfterSubmit?: boolean; maxAttempts?: number | null; status?: string; deadline?: Date | null; _id?: Types.ObjectId } | null;
  showScore: boolean;
}> {
  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  const studentOwnerId =
    (attempt.studentId as unknown as { _id?: Types.ObjectId | string })?._id?.toString() ??
    attempt.studentId?.toString();

  if (currentUser.role === "student" && studentOwnerId !== currentUser.id) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bài làm này."
    );
  }

  const examIdRef =
    (attempt.examId as unknown as { _id?: Types.ObjectId })?._id ?? attempt.examId;

  if (currentUser.role !== "student") {
    let examOwnership = attempt.examId as unknown as { createdBy?: unknown } | null;
    const assignmentDoc = attempt.assignmentId as unknown as { teacherId?: unknown } | null;
    const ownsAssignment = Boolean(
      assignmentDoc?.teacherId && String(assignmentDoc.teacherId) === currentUser.id
    );

    if (!ownsAssignment && currentUser.role === "teacher" && !examOwnership?.createdBy) {
      const examDoc = await ExamModel.findById(examIdRef).select("createdBy").lean();
      if (examDoc) {
        examOwnership = examDoc as unknown as { createdBy?: unknown };
      }
    }

    await assertTeacherCanViewAttempt(
      {
        studentId: attempt.studentId,
        examId: examOwnership,
        assignmentId: attempt.assignmentId,
      },
      currentUser.id,
      currentUser.role
    );
  }

  if (attempt.status !== "submitted" && attempt.status !== "expired") {
    throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
  }

  const assignment = attempt.assignmentId as unknown as {
    _id?: Types.ObjectId;
    showScoreAfterSubmit?: boolean;
    maxAttempts?: number | null;
    status?: string;
    deadline?: Date | null;
  } | null;
  const showScore = !(
    currentUser.role === "student" && assignment?.showScoreAfterSubmit === false
  );

  return { attempt, examIdRef, assignment, showScore };
}

export async function getAttemptResult(
  attemptId: string,
  currentUser: { id: string; role: string; accountTier?: "free" | "premium" }
): Promise<AttemptResult> {
  const loadedAttempt = await AttemptModel.findById(attemptId).populate([
    { path: "studentId", select: "name fullName email" },
    { path: "assignmentId", select: "teacherId showScoreAfterSubmit maxAttempts status deadline" },
  ]);

  const { attempt, examIdRef, showScore } =
    await assertCanViewSubmittedAttempt(loadedAttempt, currentUser);

  const hasSnapshot = Boolean(attempt.resultDetails && attempt.resultDetails.length > 0);
  let examQuery = ExamModel.findById(examIdRef);
  if (typeof (examQuery as { select?: unknown }).select === "function") {
    if (hasSnapshot) {
      examQuery = (examQuery as { select: (p: string) => typeof examQuery }).select(
        "createdBy title durationMinutes kind scoringMode postSubmissionResources status closeAt"
      );
    } else {
      examQuery = (examQuery as { select: (p: string) => typeof examQuery }).select(
        "-sections.mediaIds"
      );
    }
  }
  const populatedExam =
    typeof (examQuery as { populate?: unknown }).populate === "function"
      ? await (examQuery as { populate: (opts: unknown) => Promise<IExam | null> }).populate([])
      : await (examQuery as unknown as Promise<IExam | null>);

  if (!populatedExam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  let details: ResultQuestionDetail[];

  if (hasSnapshot) {
    details = attempt.resultDetails!.map((detail) => ({
      questionId: detail.questionId.toString(),
      questionNumber: detail.questionNumber,
      groupType: detail.groupType,
      skill: detail.skill,
      studentAnswer: detail.studentAnswer ?? null,
      acceptedAnswers: detail.acceptedAnswers ?? [],
      isCorrect: detail.isCorrect,
      explanation: detail.explanation ?? null,
      points: detail.points,
      prompt: detail.prompt,
    }));
  } else {
    const examObj =
      typeof (populatedExam as { toObject?: () => unknown }).toObject === "function"
        ? (populatedExam as { toObject: () => RawExamObject }).toObject()
        : (populatedExam as unknown as RawExamObject);
    const snapshot = buildResultDetails(examObj, attempt.answers);
    details = snapshot.details.map((d) => ({
      questionId: d.questionId.toString(),
      questionNumber: d.questionNumber,
      groupType: d.groupType,
      skill: d.skill,
      studentAnswer: d.studentAnswer,
      acceptedAnswers: d.acceptedAnswers,
      isCorrect: d.isCorrect,
      explanation: d.explanation ?? null,
      points: d.points ?? 1,
      prompt: d.prompt ?? "",
    }));
  }

  const review = await WritingReviewModel.findOne({ attemptId: attempt._id });

  const student = attempt.studentId as unknown as { name?: string; fullName?: string; email?: string } | null;
  const exam = (populatedExam ?? attempt.examId) as unknown as { title?: string; durationMinutes?: number } | null;

  const startedAt = attempt.startedAt;
  const submittedAt = attempt.submittedAt ?? attempt.updatedAt;
  const durationSeconds =
    startedAt && submittedAt
      ? Math.max(0, Math.round((new Date(submittedAt).getTime() - new Date(startedAt).getTime()) / 1000))
      : undefined;

  const examKind = (populatedExam.kind ?? "mock") as ExamKind;
  const scoringMode =
    examKind === "practice"
      ? "raw"
      : attempt.scoringMode ??
        populatedExam.scoringMode ??
        "band";
  const rawMode = scoringMode === "raw";

  let questionCount = attempt.questionCount;
  let totalPoints = attempt.totalPoints;
  if (questionCount === undefined || totalPoints === undefined) {
    const objective = details.filter((d) => d.skill !== "writing");
    if (questionCount === undefined) questionCount = objective.length;
    if (totalPoints === undefined) {
      totalPoints = objective.reduce((acc, d) => acc + (d.points ?? 1), 0);
    }
  }


  let correctCount = attempt.correctCount;
  let wrongCount = attempt.wrongCount;
  let blankCount = attempt.blankCount;
  if (
    correctCount === undefined ||
    wrongCount === undefined ||
    blankCount === undefined
  ) {
    correctCount = 0;
    wrongCount = 0;
    blankCount = 0;
    for (const detail of details) {
      if (detail.groupType?.startsWith("writing")) continue;
      if (!detail.studentAnswer || detail.studentAnswer.trim() === "") {
        blankCount += 1;
      } else if (detail.isCorrect) {
        correctCount += 1;
      } else {
        wrongCount += 1;
      }
    }
  }

  // Writing questions are excluded so a writing-only practice shows 0/0
  // instead of "0 out of N" (they are graded by a teacher, not by key).
  const objectiveDetails = details.filter(
    (detail) => detail.skill !== "writing"
  );
  const objectiveTotal = objectiveDetails.reduce(
    (acc, detail) => acc + (detail.points ?? 1),
    0
  );
  let rawScore: number | undefined;
  let percentage: number | undefined;

  if (rawMode) {
    const listening = attempt.scores?.listeningRaw ?? 0;
    const reading = attempt.scores?.readingRaw ?? 0;
    rawScore = listening + reading;
    percentage =
      objectiveTotal > 0 ? Math.round((rawScore / objectiveTotal) * 100) : 0;
  }

  if (!showScore) {
    rawScore = undefined;
    percentage = undefined;
    correctCount = undefined;
    wrongCount = undefined;
    blankCount = undefined;
    for (const d of details) {
      d.acceptedAnswers = [];
      d.isCorrect = false;
      d.explanation = null;
    }
  }

  const visibleScores = showScore ? serializeScores(attempt.scores) : {};
  if (rawMode) {
    visibleScores.listeningBand = undefined;
    visibleScores.readingBand = undefined;
    visibleScores.overallBand = undefined;
  }

  const assignmentDoc = attempt.assignmentId as unknown as {
    _id?: Types.ObjectId;
    teacherId?: Types.ObjectId;
    showScoreAfterSubmit?: boolean;
    maxAttempts?: number | null;
    status?: string;
    deadline?: Date | null;
  } | null;

  const resourcesLocked = Boolean(
    env.ENABLE_PREMIUM_TIERS &&
      showScore &&
      currentUser.role === "student" &&
      examKind === "practice" &&
      !assignmentDoc &&
      attempt.practiceMode === "free"
  );

  const postSubmissionResources =
    showScore && !resourcesLocked
      ? (populatedExam.postSubmissionResources ?? null)
      : null;

  let attemptsUsed = 0;
  let canRetake = false;
  const isExamPublished = populatedExam.status === "published";
  const isExamClosed = Boolean(
    populatedExam.closeAt && new Date(populatedExam.closeAt).getTime() < Date.now()
  );

  if (assignmentDoc && assignmentDoc._id) {
    try {
      attemptsUsed = await AttemptModel.countDocuments({
        assignmentId: assignmentDoc._id,
        studentId: attempt.studentId,
        status: { $in: ["submitted", "expired"] },
      });
    } catch {
      attemptsUsed = 0;
    }
    const isAssignmentActive = assignmentDoc.status === "active";
    const isDeadlinePassed = Boolean(
      assignmentDoc.deadline && new Date(assignmentDoc.deadline).getTime() < Date.now()
    );
    const hasAttemptsLeft =
      assignmentDoc.maxAttempts == null || attemptsUsed < assignmentDoc.maxAttempts;
    canRetake =
      isExamPublished &&
      !isExamClosed &&
      isAssignmentActive &&
      !isDeadlinePassed &&
      hasAttemptsLeft;
  } else if (examKind === "practice") {
    try {
      attemptsUsed = await AttemptModel.countDocuments({
        examId: examIdRef,
        studentId: attempt.studentId,
        assignmentId: null,
        status: { $in: ["submitted", "expired"] },
      });
    } catch {
      attemptsUsed = 0;
    }
    canRetake = isExamPublished && !isExamClosed;
  }

  return {
    attemptId: attempt._id.toString(),
    examId: examIdRef.toString(),
    examTitle: exam?.title,
    examDurationMinutes: exam?.durationMinutes,
    studentName: student?.fullName ?? student?.name,
    studentEmail: student?.email,
    status: attempt.status,
    startedAt,
    submittedAt,
    durationSeconds,
    scores: visibleScores,
    writingReview:
      showScore && review
        ? {
            id: review._id.toString(),
            attemptId: review.attemptId.toString(),
            task1: review.task1
              ? {
                  score: review.task1.score,
                  comment: review.task1.comment ?? null,
                }
              : undefined,
            task2: review.task2
              ? {
                  score: review.task2.score,
                  comment: review.task2.comment ?? null,
                }
              : undefined,
            overallWritingScore: review.overallWritingScore,
            generalFeedback: review.generalFeedback ?? null,
            teacherId: review.teacherId.toString(),
            createdAt: review.createdAt,
            updatedAt: review.updatedAt,
          }
        : null,
    details,
    postSubmissionResources,
    examKind,
    scoreMode: rawMode ? "raw" : "band",
    practiceMode: attempt.practiceMode,
    resourcesLocked,
    questionCount,
    totalPoints,
    rawScore,
    percentage,
    correctCount,
    wrongCount,
    blankCount,
    assignmentId: assignmentDoc?._id ? assignmentDoc._id.toString() : null,
    maxAttempts: assignmentDoc?.maxAttempts ?? null,
    attemptsUsed,
    canRetake,
  };
}

export interface MyAttemptExamSummary {
  id: string;
  title: string;
  durationMinutes: number;
  skills: string[];
  kind?: ExamKind;
}

export interface MyAttemptItem {
  id: string;
  exam: MyAttemptExamSummary | null;
  assignmentId: string | null;
  startedAt: Date;
  expiresAt: Date;
  submittedAt: Date | null;
  status: AttemptStatus;
  scores: IAttemptScores;
  suspicious: boolean;
  examKind?: ExamKind;
  scoringMode?: "band" | "raw";
  totalPoints?: number;
  rawScore?: number;
  percentage?: number;
  correctCount?: number;
  wrongCount?: number;
  blankCount?: number;
}

export interface MyAttemptsResult {
  items: MyAttemptItem[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export async function getMyAttempts(
  studentId: string,
  query: GetMyAttemptsQuery
): Promise<MyAttemptsResult> {
  const filter: Record<string, unknown> = {
    studentId: new mongoose.Types.ObjectId(studentId),
  };

  if (query.status) {
    const statuses = query.status
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (statuses.length === 1) {
      filter.status = statuses[0];
    } else if (statuses.length > 1) {
      filter.status = { $in: statuses };
    }
  }

  if (query.examId) {
    if (!/^[0-9a-fA-F]{24}$/.test(query.examId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID đề thi không hợp lệ.");
    }
    filter.examId = new mongoose.Types.ObjectId(query.examId);
  }

  const page = query.page ?? 1;
  const limit = query.limit ?? 10;
  const skip = (page - 1) * limit;

  const [total, attempts] = await Promise.all([
    AttemptModel.countDocuments(filter),
    AttemptModel.find(filter)
      .populate("examId", "title durationMinutes sections.skill kind")
      .sort({ startedAt: -1 })
      .skip(skip)
      .limit(limit),
  ]);

  const items: MyAttemptItem[] = attempts.map((attempt) => {
    const examDoc = attempt.examId as unknown as {
      _id: Types.ObjectId;
      title?: string;
      durationMinutes?: number;
      kind?: ExamKind;
      sections?: { skill?: string }[];
    } | null;

    const examKind: ExamKind =
      (attempt.examKind ?? examDoc?.kind ?? "mock") as ExamKind;
    const scoringMode =
      examKind === "practice"
        ? "raw"
        : attempt.scoringMode ?? "band";
    const rawScore =
      (attempt.scores?.listeningRaw ?? 0) + (attempt.scores?.readingRaw ?? 0);
    const totalPoints = attempt.totalPoints ?? 0;
    const visibleScores = serializeScores(attempt.scores);
    if (scoringMode === "raw") {
      visibleScores.listeningBand = undefined;
      visibleScores.readingBand = undefined;
      visibleScores.overallBand = undefined;
    }

    const examSummary: MyAttemptExamSummary | null = examDoc
      ? {
          id: examDoc._id.toString(),
          title: examDoc.title ?? "",
          durationMinutes: examDoc.durationMinutes ?? 0,
          skills: Array.from(
            new Set((examDoc.sections ?? []).map((s) => s.skill).filter(Boolean) as string[])
          ),
          kind: (examDoc.kind ?? examKind) as ExamKind,
        }
      : null;

    return {
      id: attempt._id.toString(),
      exam: examSummary,
      assignmentId: attempt.assignmentId ? attempt.assignmentId.toString() : null,
      startedAt: attempt.startedAt,
      expiresAt: attempt.expiresAt,
      submittedAt: attempt.submittedAt ?? null,
      status: attempt.status,
      scores: visibleScores,
      suspicious: attempt.suspicious,
      examKind,
      scoringMode,
      totalPoints,
      rawScore,
      percentage:
        scoringMode === "raw" && totalPoints > 0
          ? Math.round((rawScore / totalPoints) * 100)
          : undefined,
      correctCount: attempt.correctCount,
      wrongCount: attempt.wrongCount,
      blankCount: attempt.blankCount,
    };
  });

  return {
    items,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
}

export async function getAttemptReview(
  attemptId: string,
  currentUser: { id: string; role: string; accountTier?: "free" | "premium" }
): Promise<AttemptReviewResult> {
  const loadedAttempt = await AttemptModel.findById(attemptId).populate([
    { path: "assignmentId", select: "teacherId showScoreAfterSubmit" },
  ]);

  const { attempt, examIdRef, showScore } = await assertCanViewSubmittedAttempt(
    loadedAttempt,
    currentUser
  );

  const populatedExam = await loadPopulatedExam(examIdRef);
  const examKind = (populatedExam.kind ?? "mock") as ExamKind;
  const resourcesLocked = Boolean(
    env.ENABLE_PREMIUM_TIERS &&
      showScore &&
      currentUser.role === "student" &&
      examKind === "practice" &&
      !attempt.assignmentId &&
      attempt.practiceMode === "free"
  );
  const mediaUrlMap = await presignMediaMap(
    populatedExam,
    examMediaPresignTtl(populatedExam.durationMinutes)
  );
  const candidateExam = applyQuestionOrder(
    buildCandidateExam(populatedExam, mediaUrlMap, {
      includePostSubmitContent: showScore && !resourcesLocked,
    }),
    attempt.questionOrder ?? []
  );

  return {
    attemptId: attempt._id.toString(),
    status: attempt.status,
    showScore,
    practiceMode: attempt.practiceMode,
    resourcesLocked,
    exam: candidateExam,
    answers: (attempt.answers ?? []).map((answer) => ({
      questionId: answer.questionId.toString(),
      value: answer.value,
    })),
  };
}

export async function listSubmissions(
  currentUser: { id: string; role: string },
  query: ListSubmissionsQuery
): Promise<SubmissionListResult> {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const skip = (page - 1) * limit;

  const andClauses: Record<string, unknown>[] = [
    { status: { $in: ["submitted", "expired"] } },
  ];

  if (currentUser.role !== "admin") {
    const { scopeOr } = await getTeacherAttemptScope(currentUser.id);

    if (scopeOr.length === 0) {
      return { items: [], page, limit, total: 0, totalPages: 1 };
    }
    andClauses.push({ $or: scopeOr });
  }

  if (query.classId) {
    if (!/^[0-9a-fA-F]{24}$/.test(query.classId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID lớp học không hợp lệ.");
    }
    const cls = await ClassModel.findById(query.classId)
      .select("teacherId students")
      .lean();
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    if (currentUser.role === "teacher" && cls.teacherId.toString() !== currentUser.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền xem bài nộp của lớp học này."
      );
    }
    const classStudentIds = (cls.students ?? []).map(
      (id) => new mongoose.Types.ObjectId(String(id))
    );
    if (classStudentIds.length === 0) {
      return { items: [], page, limit, total: 0, totalPages: 1 };
    }
    andClauses.push({ studentId: { $in: classStudentIds } });
  }

  if (query.studentId) {
    if (!/^[0-9a-fA-F]{24}$/.test(query.studentId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID học viên không hợp lệ.");
    }
    andClauses.push({ studentId: new mongoose.Types.ObjectId(query.studentId) });
  }
  if (query.examId) {
    if (!/^[0-9a-fA-F]{24}$/.test(query.examId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID đề thi không hợp lệ.");
    }
    andClauses.push({ examId: new mongoose.Types.ObjectId(query.examId) });
  }
  if (query.examKind === "practice") {
    andClauses.push({ examKind: "practice" });
  } else if (query.examKind === "mock") {
    andClauses.push({
      $or: [{ examKind: "mock" }, { examKind: { $exists: false } }],
    });
  }
  if (query.skill) {
    andClauses.push({ skills: query.skill });
  }
  if (query.suspicious === "true") {
    andClauses.push({ suspicious: true });
  } else if (query.suspicious === "false") {
    andClauses.push({ suspicious: { $ne: true } });
  }

  if (query.search && query.search.trim().length > 0) {
    const regex = new RegExp(escapeRegExp(query.search.trim()), "i");
    const [matchedUsers, matchedExams] = await Promise.all([
      UserModel.find({ $or: [{ fullName: regex }, { email: regex }] })
        .select("_id")
        .lean(),
      ExamModel.find({ title: regex }).select("_id").lean(),
    ]);
    const userIds = matchedUsers.map((u) => u._id);
    const examIds = matchedExams.map((e) => e._id);
    if (userIds.length === 0 && examIds.length === 0) {
      return { items: [], page, limit, total: 0, totalPages: 1 };
    }
    andClauses.push({
      $or: [
        ...(userIds.length > 0 ? [{ studentId: { $in: userIds } }] : []),
        ...(examIds.length > 0 ? [{ examId: { $in: examIds } }] : []),
      ],
    });
  }

  const filter = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

  const [total, rawAttempts] = await Promise.all([
    AttemptModel.countDocuments(filter),
    AttemptModel.find(filter)
      .select(
        "_id studentId examId examKind scoringMode practiceMode skills startedAt submittedAt scores suspicious totalPoints questionCount correctCount wrongCount blankCount updatedAt"
      )
      .populate("studentId", "fullName email")
      .populate("examId", "title kind scoringMode sections.skill sections.part curriculum")
      .sort({ submittedAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  const attemptIds = rawAttempts.map((a) => a._id);
  const writingReviews =
    attemptIds.length > 0
      ? await WritingReviewModel.find({ attemptId: { $in: attemptIds } })
          .select("attemptId")
          .lean()
      : [];
  const gradedAttemptIds = new Set(writingReviews.map((r) => String(r.attemptId)));

  const items: SubmissionListItem[] = rawAttempts.map((attempt) => {
    const studentDoc = attempt.studentId as unknown as {
      _id?: Types.ObjectId;
      fullName?: string;
      email?: string;
    } | null;
    const examDoc = attempt.examId as unknown as {
      _id?: Types.ObjectId;
      title?: string;
      kind?: ExamKind;
      scoringMode?: "band" | "raw";
      sections?: Array<{ skill?: string; part?: number }>;
      curriculum?: { part?: number };
    } | null;

    const examKind: ExamKind =
      (attempt.examKind ?? examDoc?.kind ?? "mock") as ExamKind;
    const scoringMode: "band" | "raw" =
      examKind === "practice" ? "raw" : attempt.scoringMode ?? examDoc?.scoringMode ?? "band";
    const skills =
      attempt.skills && attempt.skills.length > 0
        ? attempt.skills
        : Array.from(
            new Set((examDoc?.sections ?? []).map((s) => s.skill).filter(Boolean) as string[])
          );
    const partLabels = buildExamPartLabels(examDoc?.sections, examDoc?.curriculum?.part);
    const startedAt = attempt.startedAt;
    const submittedAt = attempt.submittedAt ?? null;
    const durationSeconds =
      startedAt && submittedAt
        ? Math.max(
            0,
            Math.round(
              (new Date(submittedAt).getTime() - new Date(startedAt).getTime()) / 1000
            )
          )
        : null;

    const rawScore =
      (attempt.scores?.listeningRaw ?? 0) + (attempt.scores?.readingRaw ?? 0);
    const totalPoints = attempt.totalPoints ?? 0;
    const percentage =
      totalPoints > 0 ? Math.round((rawScore / totalPoints) * 100) : undefined;

    return {
      attemptId: String(attempt._id),
      studentId: studentDoc?._id ? String(studentDoc._id) : "",
      studentName: studentDoc?.fullName ?? studentDoc?.email ?? "Tài khoản đã xoá",
      studentEmail: studentDoc?.email ?? null,
      examId: examDoc?._id ? String(examDoc._id) : "",
      examTitle: examDoc?.title ?? "Đề thi đã xoá",
      examKind,
      scoringMode,
      ...(attempt.practiceMode ? { practiceMode: attempt.practiceMode } : {}),
      skills,
      partLabels,
      startedAt,
      submittedAt,
      durationSeconds,
      overallBand:
        scoringMode === "raw" ? null : (attempt.scores?.overallBand ?? null),
      listeningBand:
        scoringMode === "raw" ? null : (attempt.scores?.listeningBand ?? null),
      readingBand:
        scoringMode === "raw" ? null : (attempt.scores?.readingBand ?? null),
      writingBand: attempt.scores?.writingBand ?? null,
      rawScore,
      totalPoints,
      correctCount: attempt.correctCount,
      wrongCount: attempt.wrongCount,
      blankCount: attempt.blankCount,
      questionCount: attempt.questionCount,
      percentage,
      suspicious: Boolean(attempt.suspicious),
      writingGraded: gradedAttemptIds.has(String(attempt._id)),
    };
  });

  return {
    items,
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit) || 1,
  };
}
