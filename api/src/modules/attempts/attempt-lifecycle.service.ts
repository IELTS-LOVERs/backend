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
import { countExamPoints, isOpenEndedSkill } from "../../common/utils/exam-points.util.js";
import { calculateOverallBand } from "../../common/utils/ielts-calculator.js";
import { logger } from "../../common/utils/logger.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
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
  type ExamPurpose,
  type IBandConversion,
} from "../exams/exam.model.js";
import { PlacementInvitationModel } from "../placement/placement-invitation.model.js";
import {
  PlacementResultModel,
  upsertEntranceMilestone,
  type IPlacementEstimatedBands,
  type IPlacementGroupTypeStat,
} from "../placement/placement-result.model.js";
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
  type IWritingOutline,
} from "./attempt.model.js";
import type {
  AttemptExamResult,
  AttemptRecoveryResult,
  AttemptRevisionResult,
  AutosaveResult,
  CandidateExam,
  StartAttemptResult,
  SubmitAttemptResult,
  UpsertWritingOutlineResult,
  WritingOutlineDto,
} from "./attempt.types.js";
import type {
  TelemetryDeltaInput,
  UpsertWritingOutlineBody,
} from "./attempt.validation.js";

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

export function serializeWritingOutline(outline: IWritingOutline): WritingOutlineDto {
  const t1 = outline.task1;
  const t2 = outline.task2;
  return {
    questionId: outline.questionId.toString(),
    task: outline.task,
    ...(t1
      ? {
          task1: {
            ...(t1.diagramAbout !== undefined ? { diagramAbout: t1.diagramAbout } : {}),
            ...(t1.overview !== undefined ? { overview: t1.overview } : {}),
            ...(t1.bodyGroups !== undefined
              ? {
                  bodyGroups: t1.bodyGroups.map((bg) => ({
                    label: bg.label,
                    details: bg.details,
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(t2
      ? {
          task2: {
            ...(t2.position !== undefined ? { position: t2.position } : {}),
            ...(t2.organisation !== undefined ? { organisation: t2.organisation } : {}),
            ...(t2.paragraphs !== undefined
              ? {
                  paragraphs: t2.paragraphs.map((p) => ({
                    ...(p.point !== undefined ? { point: p.point } : {}),
                    ...(p.explanation !== undefined ? { explanation: p.explanation } : {}),
                    ...(p.example !== undefined ? { example: p.example } : {}),
                    ...(p.link !== undefined ? { link: p.link } : {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
    updatedAt: outline.updatedAt,
  };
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

export type AttemptActorContext = {
  role: string;
  accountTier?: "free" | "premium";
  proExpiresAt?: Date | null;
  proTrialEndsAt?: Date | null;
};

export async function startAttempt(
  studentId: string,
  examId: string,
  assignmentId?: string,
  practiceMode?: "free" | "premium",
  actor?: AttemptActorContext,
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
  const isPlacement = exam.purpose === "placement";
  const examScoringMode: "band" | "raw" =
    isPractice ? "raw" : exam.scoringMode ?? "band";
  const bandConversionSnapshot: IBandConversion | undefined =
    !isPractice && examScoringMode === "band" ? exam.bandConversion : undefined;

  let activePlacementInvitation: {
    _id: mongoose.Types.ObjectId;
    attemptId?: mongoose.Types.ObjectId;
    status: string;
    intakeCompletedAt?: Date;
  } | null = null;
  if (isPlacement) {
    activePlacementInvitation = await PlacementInvitationModel.findOne({
      studentId: new mongoose.Types.ObjectId(studentId),
      examId: exam._id,
      status: { $in: ["assigned", "in_progress"] },
    });
    if (!activePlacementInvitation) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Tài khoản chưa được cấp quyền làm bài kiểm tra đầu vào."
      );
    }
    if (!activePlacementInvitation.intakeCompletedAt) {
      throw new BadRequestError("VALIDATION_ERROR", "Vui lòng hoàn thành hồ sơ đầu vào trước khi bắt đầu bài thi.");
    }
  }

  const bindPlacementAttempt = async (attemptId: mongoose.Types.ObjectId) => {
    if (!activePlacementInvitation) return;
    const bound = await PlacementInvitationModel.updateOne(
      { _id: activePlacementInvitation._id, status: { $in: ["assigned", "in_progress"] } },
      { $set: { status: "in_progress", attemptId } }
    );
    if (!bound.matchedCount && !bound.modifiedCount) {
      await AttemptModel.updateOne(
        { _id: attemptId, status: "in_progress" },
        { $set: { status: "expired", submittedAt: new Date(), isSubmitting: false } }
      );
      throw new ForbiddenError("FORBIDDEN", "Lượt kiểm tra đầu vào không còn hoạt động.");
    }
  };

  if (
    env.REQUIRE_ASSIGNMENT_FOR_ATTEMPT &&
    !assignmentId &&
    !isPractice &&
    !activePlacementInvitation
  ) {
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

    let resolvedActor: AttemptActorContext | undefined = actor;
    if (
      examIsPremium ||
      (isPractice && practiceMode === "premium") ||
      (isPractice && !effectivePracticeMode && actor?.role === "student")
    ) {
      let resolvedRole = actor?.role;
      let resolvedTier = actor?.accountTier;
      let resolvedProExpiresAt = actor?.proExpiresAt;
      let resolvedProTrialEndsAt = actor?.proTrialEndsAt;
      if (!resolvedRole || !resolvedTier) {
        const userDoc = await UserModel.findById(studentId)
          .select("role accountTier proExpiresAt proTrialEndsAt")
          .lean();
        resolvedRole = resolvedRole ?? userDoc?.role;
        resolvedTier = resolvedTier ?? userDoc?.accountTier ?? "free";
        resolvedProExpiresAt = resolvedProExpiresAt ?? userDoc?.proExpiresAt ?? null;
        resolvedProTrialEndsAt = resolvedProTrialEndsAt ?? userDoc?.proTrialEndsAt ?? null;
      }
      resolvedActor = resolvedRole
        ? {
            role: resolvedRole,
            accountTier: resolvedTier,
            proExpiresAt: resolvedProExpiresAt,
            proTrialEndsAt: resolvedProTrialEndsAt,
          }
        : undefined;
    }

    const userHasPro = resolvedActor ? hasProAccess(resolvedActor) : true;

    if (examIsPremium || (isPractice && practiceMode === "premium")) {
      if (!userHasPro) {
        throw new ForbiddenError(
          "PREMIUM_REQUIRED",
          "Chế độ hoặc bộ đề này chỉ dành cho tài khoản Premium. Vui lòng liên hệ giáo viên để nâng cấp."
        );
      }
    }

    if (isPractice && !effectivePracticeMode && resolvedActor?.role === "student") {
      effectivePracticeMode = userHasPro ? "premium" : "free";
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

  const lockPremiumSupport = Boolean(
    env.ENABLE_PREMIUM_TIERS &&
      isPractice &&
      !assignmentId &&
      actor?.role === "student" &&
      (effectivePracticeMode === "free" || !hasProAccess(actor))
  );
  const populatedExam = await loadPopulatedExam(examId);
  const mediaUrlMap = await presignMediaMap(
    populatedExam,
    examMediaPresignTtl(effectiveDurationForPresign),
    { lockPremiumSupport }
  );
  const candidateExam = buildCandidateExam(populatedExam, mediaUrlMap, {
    lockPremiumSupport,
  });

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

    if (isPlacement && activePlacementInvitation) {
      throw new ConflictError(
        "PLACEMENT_ALREADY_COMPLETED",
        "Bài kiểm tra đầu vào đã được nộp do hết thời gian làm bài."
      );
    }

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

    if (
      activePlacementInvitation &&
      (activePlacementInvitation.status !== "in_progress" ||
        activePlacementInvitation.attemptId?.toString() !== existingAttempt._id.toString())
    ) {
      await bindPlacementAttempt(existingAttempt._id);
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
    if (isOpenEndedSkill(s.skill)) continue;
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
      examPurpose: (exam.purpose ?? "standard") as ExamPurpose,
      ...(effectivePracticeMode ? { practiceMode: effectivePracticeMode } : {}),
      ...(isUnlimitedRequest ? { isUnlimitedTime: true } : {}),
      ...(customDurationMinutes !== undefined ? { customDurationMinutes } : {}),
      scoringMode: examScoringMode,
      bandConversionSnapshot,
      skills,
      questionCount,
      totalPoints,
    });

    await bindPlacementAttempt(attempt._id);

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

        await bindPlacementAttempt(concurrentAttempt._id);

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
    { returnDocument: "after" }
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
      hasSpeaking,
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
      speakingBand: existingScores.speakingBand,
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
      scores.speakingBand = undefined;
      scores.overallBand = undefined;
    } else if (!hasWriting && !hasSpeaking && (hasListening || hasReading)) {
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
    void ExamModel.updateOne(
      { _id: attempt.examId },
      {
        $inc: { "stats.submittedAttemptCount": 1 },
        $set: { "stats.lastSubmittedAt": submittedAt },
      }
    ).catch((err: unknown) =>
      logger.warn("exam.stats_inc_failed", {
        examId: attempt.examId.toString(),
        message: err instanceof Error ? err.message : String(err),
      })
    );
    void touchUserLastActive(attempt.studentId.toString());
    if (assignment?.classId && mongoose.connection.readyState === 1) {
      void ClassModel.updateOne({ _id: assignment.classId }, { $max: { lastActivityAt: submittedAt } }, { timestamps: false })
        .catch((error: unknown) => logger.warn("class.activity_update_failed", { message: String(error) }));
    }
    await refreshAttemptRiskScore(updatedAttempt, populatedExam.durationMinutes);

    const isPlacementAttempt =
      (claimedAttempt.examPurpose ??
        attempt.examPurpose ??
        (populatedExam as { purpose?: ExamPurpose }).purpose ??
        "standard") === "placement";

    if (isPlacementAttempt) {
      const statBuckets = new Map<
        string,
        { skill: "listening" | "reading"; groupType: string; correct: number; total: number }
      >();
      for (const detail of snapshot.details) {
        if ((detail.skill !== "listening" && detail.skill !== "reading") || !detail.groupType) {
          continue;
        }
        const key = `${detail.skill}::${detail.groupType}`;
        const bucket = statBuckets.get(key) ?? {
          skill: detail.skill,
          groupType: detail.groupType,
          correct: 0,
          total: 0,
        };
        bucket.total += 1;
        if (detail.isCorrect) bucket.correct += 1;
        statBuckets.set(key, bucket);
      }
      const groupTypeStats: IPlacementGroupTypeStat[] = Array.from(
        statBuckets.values()
      ).map((b) => ({
        skill: b.skill,
        groupType: b.groupType,
        correct: b.correct,
        total: b.total,
        accuracyPct: b.total > 0 ? Math.round((b.correct / b.total) * 100) : 0,
      }));
      const weakGroupTypes = Array.from(
        new Set(
          [...groupTypeStats]
            .filter((s) => s.accuracyPct < 80)
            .sort((a, b) => a.accuracyPct - b.accuracyPct || b.total - a.total)
            .map((s) => s.groupType)
        )
      ).slice(0, 3);

      const estimatedBands: IPlacementEstimatedBands = {};
      if (hasListening && listeningGrouped.length > 0) {
        const totalL = listeningGrouped.length;
        const rawL = scores.listeningRaw ?? 0;
        const isEstimate = totalL < 40;
        const scaledL = isEstimate ? Math.round((rawL * 40) / totalL) : rawL;
        estimatedBands.listening = {
          band: resolveBandScore(scaledL, "listening", bandConversion),
          isEstimate,
        };
      }
      if (hasReading && readingGrouped.length > 0) {
        const totalR = readingGrouped.length;
        const rawR = scores.readingRaw ?? 0;
        const isEstimate = totalR < 40;
        const scaledR = isEstimate ? Math.round((rawR * 40) / totalR) : rawR;
        estimatedBands.reading = {
          band: resolveBandScore(scaledR, "reading", bandConversion),
          isEstimate,
        };
      }

      const invitation = await PlacementInvitationModel.findOne({
        $or: [
          { attemptId: attempt._id },
          {
            studentId: attempt.studentId,
            examId: attempt.examId,
            status: { $in: ["assigned", "in_progress"] },
          },
        ],
      });
      if (invitation?.status === "revoked") {
        throw new ForbiddenError("FORBIDDEN", "Lượt kiểm tra đầu vào đã bị thu hồi.");
      }
      if (invitation) {
        const completed = await PlacementInvitationModel.updateOne(
          { _id: invitation._id, status: { $in: ["assigned", "in_progress", "completed"] } },
          { $set: { status: "completed", attemptId: attempt._id } }
        );
        if (!completed.matchedCount && !completed.modifiedCount) {
          throw new ForbiddenError("FORBIDDEN", "Lượt kiểm tra đầu vào đã bị thu hồi.");
        }
      }
      const visibleToStudent = invitation?.showScoreAfterSubmit ?? true;

      await PlacementResultModel.findOneAndUpdate(
        { attemptId: attempt._id },
        {
          $set: {
            userId: attempt.studentId,
            examId: attempt.examId,
            ...(invitation ? { invitationId: invitation._id } : {}),
            groupTypeStats,
            weakGroupTypes,
            estimatedBands,
            syncedToEntranceMilestoneAt: submittedAt,
            visibleToStudent,
          },
        },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      );

      await upsertEntranceMilestone(attempt.studentId, {
        testDate: submittedAt,
        ...(estimatedBands.listening ? { listening: estimatedBands.listening.band } : {}),
        ...(estimatedBands.reading ? { reading: estimatedBands.reading.band } : {}),
      });

    }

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
  studentId: string,
  actor?: AttemptActorContext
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

  const isPracticeAttempt =
    (attempt.examKind ?? populatedExam.kind ?? "mock") === "practice";
  const lockPremiumSupport = Boolean(
    env.ENABLE_PREMIUM_TIERS &&
      isPracticeAttempt &&
      !attempt.assignmentId &&
      attempt.practiceMode === "free" &&
      (actor ? !hasProAccess(actor) : true)
  );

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
    answers: (attempt.answers ?? []).map((answer) => ({
      questionId: answer.questionId.toString(),
      value: answer.value,
    })),
    ...(isPracticeAttempt
      ? {
          writingOutlines: (attempt.writingOutlines ?? []).map(serializeWritingOutline),
        }
      : {}),
    exam: applyQuestionOrder(
      buildCandidateExam(
        populatedExam,
        await presignMediaMap(
          populatedExam,
          examMediaPresignTtl(
            isUnlimitedTime
              ? Math.max(populatedExam.durationMinutes, 24 * 60)
              : attempt.customDurationMinutes ?? populatedExam.durationMinutes
          ),
          { lockPremiumSupport }
        ),
        { lockPremiumSupport }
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
  studentId: string,
  actor?: AttemptActorContext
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
  const isPracticeAttempt =
    (attempt.examKind ?? populatedExam.kind ?? "mock") === "practice";
  const lockPremiumSupport = Boolean(
    env.ENABLE_PREMIUM_TIERS &&
      isPracticeAttempt &&
      !attempt.assignmentId &&
      attempt.practiceMode === "free" &&
      (actor ? !hasProAccess(actor) : true)
  );
  const mediaUrlMap = await presignMediaMap(
    populatedExam,
    examMediaPresignTtl(
      isUnlimitedTime
        ? Math.max(populatedExam.durationMinutes, 24 * 60)
        : attempt.customDurationMinutes ?? populatedExam.durationMinutes
    ),
    { lockPremiumSupport }
  );

  return {
    exam: applyQuestionOrder(
      buildCandidateExam(populatedExam, mediaUrlMap, { lockPremiumSupport }),
      attempt.questionOrder ?? []
    ),
    ...(isPracticeAttempt
      ? {
          writingOutlines: (attempt.writingOutlines ?? []).map(serializeWritingOutline),
        }
      : {}),
    revision: populatedExam.contentRevision ?? 0,
    remainingSeconds: isUnlimitedTime
      ? 0
      : computeRemainingSeconds(attempt.expiresAt),
    ...(isUnlimitedTime ? { isUnlimitedTime: true } : {}),
    updatedAt: populatedExam.updatedAt,
  };
}

export async function upsertWritingOutline(
  attemptId: string,
  studentId: string,
  input: UpsertWritingOutlineBody
): Promise<UpsertWritingOutlineResult> {
  if (!/^[0-9a-fA-F]{24}$/.test(String(attemptId).trim())) {
    throw new BadRequestError("VALIDATION_ERROR", "ID bài làm không hợp lệ.");
  }
  if (!/^[0-9a-fA-F]{24}$/.test(String(input.questionId ?? "").trim())) {
    throw new BadRequestError("VALIDATION_ERROR", "ID câu hỏi không hợp lệ.");
  }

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
      "Thời gian làm bài thi đã kết thúc. Không thể lưu dàn ý."
    );
  }

  const exam = (await ExamModel.findById(attempt.examId)
    .select("kind sections.skill")
    .lean()) as unknown as {
    kind?: ExamKind;
    sections?: Array<{ skill?: string }>;
  } | null;

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  const isPractice = (exam.kind ?? attempt.examKind ?? "mock") === "practice";
  const hasWriting = (exam.sections ?? []).some((s) => s.skill === "writing");
  if (!isPractice || !hasWriting) {
    throw new BadRequestError(
      "LESSON_STEP_UNAVAILABLE",
      "Chức năng lập dàn ý chỉ khả dụng cho bài luyện tập Writing."
    );
  }

  const existingIds = new Set(
    (attempt.writingOutlines ?? []).map((o) => o.questionId.toString())
  );
  if (!existingIds.has(input.questionId) && existingIds.size >= 2) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Số lượng dàn ý tối đa là 2 câu Writing."
    );
  }

  const now = new Date();
  const qObjId = new mongoose.Types.ObjectId(input.questionId);
  const outlineDoc: IWritingOutline = {
    questionId: qObjId,
    task: input.task,
    ...(input.task === 1 && input.task1
      ? {
          task1: {
            ...(input.task1.diagramAbout !== undefined
              ? { diagramAbout: input.task1.diagramAbout }
              : {}),
            ...(input.task1.overview !== undefined
              ? { overview: input.task1.overview }
              : {}),
            ...(input.task1.bodyGroups !== undefined
              ? {
                  bodyGroups: input.task1.bodyGroups.map((bg) => ({
                    label: bg.label,
                    details: bg.details,
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(input.task === 2 && input.task2
      ? {
          task2: {
            ...(input.task2.position !== undefined
              ? { position: input.task2.position }
              : {}),
            ...(input.task2.organisation !== undefined
              ? { organisation: input.task2.organisation }
              : {}),
            ...(input.task2.paragraphs !== undefined
              ? {
                  paragraphs: input.task2.paragraphs.map((p) => ({
                    ...(p.point !== undefined ? { point: p.point } : {}),
                    ...(p.explanation !== undefined
                      ? { explanation: p.explanation }
                      : {}),
                    ...(p.example !== undefined ? { example: p.example } : {}),
                    ...(p.link !== undefined ? { link: p.link } : {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
    updatedAt: now,
  };

  const graceCutoff = new Date(Date.now() - EXAM_GRACE_PERIOD_SECONDS * 1000);
  const updated = await AttemptModel.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(attemptId),
      studentId: new mongoose.Types.ObjectId(studentId),
      status: "in_progress",
      isSubmitting: { $ne: true },
      $or: [{ isUnlimitedTime: true }, { expiresAt: { $gte: graceCutoff } }],
    },
    [
      {
        $set: {
          writingOutlines: {
            $slice: [
              {
                $concatArrays: [
                  {
                    $filter: {
                      input: { $ifNull: ["$writingOutlines", []] },
                      as: "o",
                      cond: { $ne: ["$$o.questionId", qObjId] },
                    },
                  },
                  [{ $literal: outlineDoc }],
                ],
              },
              -2,
            ],
          },
        },
      },
    ],
    { returnDocument: "after", updatePipeline: true, select: "_id" }
  );

  if (!updated) {
    const latest = await findOwnedAttempt(attemptId, studentId);
    if (latest.status !== "in_progress" || latest.isSubmitting) {
      throw new BadRequestError("EXAM_ALREADY_SUBMITTED", "Bài thi đã được nộp trước đó.");
    }
    const latestGraceDeadline =
      latest.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000;
    if (!latest.isUnlimitedTime && Date.now() > latestGraceDeadline) {
      throw new ForbiddenError(
        "EXAM_EXPIRED",
        "Thời gian làm bài thi đã kết thúc. Không thể lưu dàn ý."
      );
    }
    throw new BadRequestError("VALIDATION_ERROR", "Không thể lưu dàn ý.");
  }

  void touchUserLastActive(studentId);
  return { outline: serializeWritingOutline(outlineDoc) };
}

export async function autosaveAnswers(
  attemptId: string,
  studentId: string,
  answers: { questionId: string; value: string }[],
  writingTelemetry?: TelemetryDeltaInput[]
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

  const telemetryMap = new Map<
    string,
    {
      questionId: mongoose.Types.ObjectId;
      activeWritingMsDelta: number;
      keystrokesDelta: number;
      blockedPasteCountDelta: number;
      suspectedInsertCountDelta: number;
      structuredModeMsDelta: number;
    }
  >();
  for (const rawDelta of writingTelemetry ?? []) {
    const qId = String(rawDelta.questionId ?? "").trim();
    if (!/^[0-9a-fA-F]{24}$/.test(qId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID câu hỏi không hợp lệ.");
    }
    const existing = telemetryMap.get(qId);
    if (existing) {
      existing.activeWritingMsDelta += rawDelta.activeWritingMsDelta ?? 0;
      existing.keystrokesDelta += rawDelta.keystrokesDelta ?? 0;
      existing.blockedPasteCountDelta += rawDelta.blockedPasteCountDelta ?? 0;
      existing.suspectedInsertCountDelta += rawDelta.suspectedInsertCountDelta ?? 0;
      existing.structuredModeMsDelta += rawDelta.structuredModeMsDelta ?? 0;
    } else {
      telemetryMap.set(qId, {
        questionId: new mongoose.Types.ObjectId(qId),
        activeWritingMsDelta: rawDelta.activeWritingMsDelta ?? 0,
        keystrokesDelta: rawDelta.keystrokesDelta ?? 0,
        blockedPasteCountDelta: rawDelta.blockedPasteCountDelta ?? 0,
        suspectedInsertCountDelta: rawDelta.suspectedInsertCountDelta ?? 0,
        structuredModeMsDelta: rawDelta.structuredModeMsDelta ?? 0,
      });
    }
  }
  if (telemetryMap.size > 2) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Số lượng telemetry Writing tối đa 2 câu mỗi lần lưu."
    );
  }
  const telemetryList = [...telemetryMap.values()];

  if (deduped.size === 0 && telemetryList.length === 0) {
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

  const telemetrySetFields: Record<string, unknown> = {};
  if (telemetryList.length > 0) {
    const incomingTelemetryIds = telemetryList.map((t) => t.questionId);
    const mergedTelemetryItems = telemetryList.map((delta) => ({
      $let: {
        vars: {
          existing: {
            $first: {
              $filter: {
                input: { $ifNull: ["$writingTelemetry", []] },
                as: "stored",
                cond: { $eq: ["$$stored.questionId", delta.questionId] },
              },
            },
          },
        },
        in: {
          questionId: delta.questionId,
          activeWritingMs: {
            $add: [{ $ifNull: ["$$existing.activeWritingMs", 0] }, delta.activeWritingMsDelta],
          },
          firstInputAt: { $ifNull: ["$$existing.firstInputAt", savedAt] },
          lastInputAt: savedAt,
          keystrokes: {
            $add: [{ $ifNull: ["$$existing.keystrokes", 0] }, delta.keystrokesDelta],
          },
          blockedPasteCount: {
            $add: [
              { $ifNull: ["$$existing.blockedPasteCount", 0] },
              delta.blockedPasteCountDelta,
            ],
          },
          suspectedInsertCount: {
            $add: [
              { $ifNull: ["$$existing.suspectedInsertCount", 0] },
              delta.suspectedInsertCountDelta,
            ],
          },
          structuredModeMs: {
            $add: [
              { $ifNull: ["$$existing.structuredModeMs", 0] },
              delta.structuredModeMsDelta,
            ],
          },
        },
      },
    }));

    telemetrySetFields.writingTelemetry = {
      $slice: [
        {
          $concatArrays: [
            {
              $filter: {
                input: { $ifNull: ["$writingTelemetry", []] },
                as: "t",
                cond: { $not: { $in: ["$$t.questionId", incomingTelemetryIds] } },
              },
            },
            mergedTelemetryItems,
          ],
        },
        -2,
      ],
    };
  }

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
          answers:
            deduped.size > 0
              ? {
                  $concatArrays: [
                    {
                      $filter: {
                        input: { $ifNull: ["$answers", []] },
                        as: "a",
                        cond: { $not: { $in: ["$$a.questionId", incomingObjectIds] } },
                      },
                    },
                    incomingDocs.map((answer) =>
                      answer.value.startsWith("$")
                        ? { ...answer, value: { $literal: answer.value } }
                        : answer
                    ),
                  ],
                }
              : "$answers",
          sameQuestionWordJumps:
            deduped.size > 0
              ? {
                  $cond: [
                    { $in: ["writing", { $ifNull: ["$skills", []] }] },
                    wordJumpExpression,
                    "$sameQuestionWordJumps",
                  ],
                }
              : "$sameQuestionWordJumps",
          ...telemetrySetFields,
        },
      },
    ],
    { returnDocument: "after", updatePipeline: true, select: "expiresAt isUnlimitedTime" }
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
  let shouldHide = Boolean(
    attempt.assignmentId && hidden.has(attempt.assignmentId.toString())
  );
  if (!shouldHide && (attempt.examPurpose ?? "standard") === "placement") {
    const placementResult = await PlacementResultModel.findOne({
      attemptId: attempt._id,
    })
      .select("visibleToStudent")
      .lean();
    if (placementResult && placementResult.visibleToStudent === false) {
      shouldHide = true;
    }
  }
  return shouldHide ? maskHiddenAttemptFields(result) : result;
}
