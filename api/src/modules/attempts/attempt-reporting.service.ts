import mongoose, { type Types } from "mongoose";
import { env } from "../../config/env.js";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import {
  assertTeacherCanViewAttempt,
  getTeacherAttemptScope,
} from "../../common/utils/attempt-access.util.js";
import { buildExamPartLabels } from "../../common/utils/attempt-summary.util.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel, type ExamKind } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { UserModel } from "../users/user.model.js";
import {
  applyQuestionOrder,
  buildCandidateExam,
  examMediaPresignTtl,
  loadPopulatedExam,
  presignMediaMap,
} from "./attempt-candidate.builder.js";
import { buildResultDetails, serializeScores } from "./attempt-grading.js";
import { computeNextHalfBandGap, diagnoseAttemptPacing } from "./attempt-diagnostics.js";
import {
  isHiddenStudentAttempt,
  maskHiddenAttemptFields,
  resolveHiddenAssignmentIdSetFromAttempts,
} from "./attempt-visibility.util.js";
import { AttemptModel, type IAttempt } from "./attempt.model.js";
import type {
  AttemptResult,
  AttemptReviewResult,
  MyAttemptExamSummary,
  MyAttemptItem,
  MyAttemptsResult,
  RawExamObject,
  ResultQuestionDetail,
  SubmissionListItem,
  SubmissionListResult,
} from "./attempt.types.js";
import type { GetMyAttemptsQuery, ListSubmissionsQuery } from "./attempt.validation.js";

async function assertCanViewSubmittedAttempt(
  attempt: IAttempt | null,
  currentUser: { id: string; role: string }
): Promise<{
  attempt: IAttempt;
  examIdRef: Types.ObjectId;
  assignment: {
    showScoreAfterSubmit?: boolean;
    maxAttempts?: number | null;
    status?: string;
    deadline?: Date | null;
    _id?: Types.ObjectId;
  } | null;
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
  const showScore = !isHiddenStudentAttempt(currentUser.role, assignment);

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
  const projection = hasSnapshot
    ? "createdBy title durationMinutes kind scoringMode bandConversion postSubmissionResources status closeAt sections.skill sections.part sections.title sections.questionGroups.questions._id"
    : "-sections.mediaIds";
  const populatedExam = await ExamModel.findById(examIdRef).select(projection).lean();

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
    const snapshot = buildResultDetails(
      populatedExam as unknown as RawExamObject,
      attempt.answers
    );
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

  const student = attempt.studentId as unknown as {
    name?: string;
    fullName?: string;
    email?: string;
  } | null;
  const exam = (populatedExam ?? attempt.examId) as unknown as {
    title?: string;
    durationMinutes?: number;
  } | null;

  const startedAt = attempt.startedAt;
  const submittedAt = attempt.submittedAt ?? attempt.updatedAt;
  const durationSeconds =
    startedAt && submittedAt
      ? Math.max(
          0,
          Math.round(
            (new Date(submittedAt).getTime() - new Date(startedAt).getTime()) / 1000
          )
        )
      : undefined;

  const examKind = (attempt.examKind ?? populatedExam.kind ?? "mock") as ExamKind;
  const scoringMode =
    examKind === "practice"
      ? "raw"
      : attempt.scoringMode ?? populatedExam.scoringMode ?? "band";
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
  const objectiveDetails = details.filter((detail) => detail.skill !== "writing");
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
  const diagnostics: Pick<AttemptResult, "nextHalfBandGaps" | "sectionBreakdown" | "pacingDiagnosis"> = {};
  if (showScore && objectiveDetails.length > 0) {
    const detailsById = new Map(objectiveDetails.map((detail) => [detail.questionId, detail]));
    diagnostics.sectionBreakdown = (populatedExam.sections ?? []).flatMap((section) => {
      if (section.skill === "writing") return [];
      const items = (section.questionGroups ?? []).flatMap((group) =>
        (group.questions ?? []).flatMap((question) => {
          const detail = detailsById.get(question._id?.toString() ?? "");
          return detail ? [detail] : [];
        })
      );
      if (!items.length) return [];
      const correct = items.filter((item) => item.isCorrect).length;
      const blank = items.filter((item) => !item.studentAnswer?.trim()).length;
      return [{
        skill: section.skill, part: section.part, title: section.title ?? "", total: items.length,
        correct, wrong: Math.max(0, items.length - correct - blank), blank,
        accuracyPct: Math.round(correct / items.length * 100),
      }];
    });
    if (!rawMode) {
      diagnostics.nextHalfBandGaps = (["listening", "reading"] as const).flatMap((skill) => {
        const currentBand = visibleScores[`${skill}Band`];
        const skillDetails = objectiveDetails.filter((detail) => detail.skill === skill);
        if (currentBand == null || !skillDetails.length || skillDetails.some((detail) => (detail.points ?? 1) !== 1)) {
          return [];
        }
        const gap = computeNextHalfBandGap({
          skill, currentBand,
          currentCorrect: skillDetails.filter((detail) => detail.isCorrect).length,
          questionCount: skillDetails.length,
          bandConversion: attempt.bandConversionSnapshot ?? populatedExam.bandConversion,
        });
        return gap ? [gap] : [];
      });
    }
    if (durationSeconds !== undefined) {
      diagnostics.pacingDiagnosis = diagnoseAttemptPacing({
        durationSeconds, durationMinutes: populatedExam.durationMinutes,
        questionCount: objectiveDetails.length, blankCount: blankCount ?? 0, wrongCount: wrongCount ?? 0,
      });
    }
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
    attemptsUsed = await AttemptModel.countDocuments({
      assignmentId: assignmentDoc._id,
      studentId: attempt.studentId,
      status: { $in: ["submitted", "expired"] },
    });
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
    attemptsUsed = await AttemptModel.countDocuments({
      examId: examIdRef,
      studentId: attempt.studentId,
      assignmentId: null,
      status: { $in: ["submitted", "expired"] },
    });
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
    showScore,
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
                  ...(review.task1.criteria ? { criteria: review.task1.criteria } : {}),
                }
              : undefined,
            task2: review.task2
              ? {
                  score: review.task2.score,
                  comment: review.task2.comment ?? null,
                  ...(review.task2.criteria ? { criteria: review.task2.criteria } : {}),
                }
              : undefined,
            overallWritingScore: review.overallWritingScore,
            ...(review.errorTags ? { errorTags: review.errorTags } : {}),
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
    ...diagnostics,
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

  if (query.examId && !/^[0-9a-fA-F]{24}$/.test(query.examId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID đề thi không hợp lệ.");
  }

  if (query.examKind === "practice") {
    filter.examKind = "practice";
  } else if (query.examKind === "mock") {
    filter.$or = [{ examKind: "mock" }, { examKind: { $exists: false } }];
  }

  if (query.skill) {
    filter.skills = query.skill;
  }

  const page = query.page ?? 1;
  const limit = query.limit ?? 10;
  const skip = (page - 1) * limit;

  if (query.search && query.search.trim().length > 0) {
    const regex = new RegExp(escapeRegExp(query.search.trim()), "i");
    const matchedExams = (await ExamModel.find({ title: regex })
      .select("_id")
      .lean()) as unknown as Array<{ _id: Types.ObjectId }>;
    const matchedIds = matchedExams.map((e) => e._id);
    if (matchedIds.length === 0) {
      return {
        items: [],
        pagination: { total: 0, page, limit, totalPages: 1 },
      };
    }
    if (query.examId) {
      const hasMatch = matchedIds.some((id) => id.toString() === query.examId);
      if (!hasMatch) {
        return {
          items: [],
          pagination: { total: 0, page, limit, totalPages: 1 },
        };
      }
      filter.examId = new mongoose.Types.ObjectId(query.examId);
    } else {
      filter.examId = { $in: matchedIds };
    }
  } else if (query.examId) {
    filter.examId = new mongoose.Types.ObjectId(query.examId);
  }

  const [total, attempts] = await Promise.all([
    AttemptModel.countDocuments(filter),
    AttemptModel.find(filter)
      .populate("examId", "title durationMinutes sections.skill kind")
      .sort({ startedAt: -1 })
      .skip(skip)
      .limit(limit),
  ]);

  const hiddenAssignmentIds = await resolveHiddenAssignmentIdSetFromAttempts(attempts);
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

    const item: MyAttemptItem = {
      id: attempt._id.toString(),
      exam: examSummary,
      assignmentId: attempt.assignmentId ? attempt.assignmentId.toString() : null,
      startedAt: attempt.startedAt,
      expiresAt: attempt.expiresAt,
      submittedAt: attempt.submittedAt ?? null,
      ...(attempt.isUnlimitedTime ? { isUnlimitedTime: true } : {}),
      ...(attempt.customDurationMinutes !== undefined
        ? { customDurationMinutes: attempt.customDurationMinutes }
        : {}),
      ...(attempt.isLateSubmission !== undefined ? { isLateSubmission: attempt.isLateSubmission } : {}),
      ...(attempt.submittedAt && attempt.startedAt ? { durationSeconds: Math.max(0, Math.round(
        (attempt.submittedAt.getTime() - attempt.startedAt.getTime()) / 1000
      )) } : {}),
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
    return item.assignmentId && hiddenAssignmentIds.has(item.assignmentId)
      ? maskHiddenAttemptFields(item)
      : item;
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

  if (query.gradingStatus === "pending_writing") {
    andClauses.push({ skills: "writing" });
  }

  const filter = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

  const mapAttemptToSubmissionItem = (
    attempt: {
      _id: Types.ObjectId;
      studentId?: unknown;
      examId?: unknown;
      examKind?: ExamKind;
      scoringMode?: "band" | "raw";
      practiceMode?: "free" | "premium";
      skills?: string[];
      startedAt?: Date;
      submittedAt?: Date | null;
      scores?: {
        listeningRaw?: number;
        readingRaw?: number;
        overallBand?: number;
        listeningBand?: number;
        readingBand?: number;
        writingBand?: number;
      };
      suspicious?: boolean;
      totalPoints?: number;
      correctCount?: number;
      wrongCount?: number;
      blankCount?: number;
      questionCount?: number;
    },
    writingGraded: boolean
  ): SubmissionListItem => {
    const studentDoc = attempt.studentId as {
      _id?: Types.ObjectId;
      fullName?: string;
      email?: string;
    } | null;
    const examDoc = attempt.examId as {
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
    const startedAt = attempt.startedAt as Date;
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
      writingGraded,
    };
  };

  if (query.gradingStatus === "pending_writing" || query.gradingStatus === "graded") {
    const postLookupMatch: Record<string, unknown> =
      query.gradingStatus === "pending_writing"
        ? { _reviews: { $size: 0 } }
        : {
            $or: [
              { "_reviews.0": { $exists: true } },
              { skills: { $ne: "writing" } },
            ],
          };

    const [aggResult] = await AttemptModel.aggregate<{
      metadata: Array<{ total: number }>;
      items: Array<
        Parameters<typeof mapAttemptToSubmissionItem>[0] & {
          writingGraded?: boolean;
        }
      >;
    }>([
      { $match: filter },
      {
        $lookup: {
          from: WritingReviewModel.collection.name,
          localField: "_id",
          foreignField: "attemptId",
          as: "_reviews",
        },
      },
      { $match: postLookupMatch },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          items: [
            { $sort: { submittedAt: -1, createdAt: -1 } },
            { $skip: skip },
            { $limit: limit },
            {
              $lookup: {
                from: UserModel.collection.name,
                localField: "studentId",
                foreignField: "_id",
                pipeline: [{ $project: { fullName: 1, email: 1 } }],
                as: "_student",
              },
            },
            {
              $lookup: {
                from: ExamModel.collection.name,
                localField: "examId",
                foreignField: "_id",
                pipeline: [
                  {
                    $project: {
                      title: 1,
                      kind: 1,
                      scoringMode: 1,
                      "sections.skill": 1,
                      "sections.part": 1,
                      curriculum: 1,
                    },
                  },
                ],
                as: "_exam",
              },
            },
            {
              $project: {
                _id: 1,
                studentId: { $arrayElemAt: ["$_student", 0] },
                examId: { $arrayElemAt: ["$_exam", 0] },
                examKind: 1,
                scoringMode: 1,
                practiceMode: 1,
                skills: 1,
                startedAt: 1,
                submittedAt: 1,
                scores: 1,
                suspicious: 1,
                totalPoints: 1,
                questionCount: 1,
                correctCount: 1,
                wrongCount: 1,
                blankCount: 1,
                updatedAt: 1,
                writingGraded: { $gt: [{ $size: "$_reviews" }, 0] },
              },
            },
          ],
        },
      },
    ]);

    const total = aggResult?.metadata?.[0]?.total ?? 0;
    const items = (aggResult?.items ?? []).map((attempt) =>
      mapAttemptToSubmissionItem(attempt, Boolean(attempt.writingGraded))
    );

    return {
      items,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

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

  const items: SubmissionListItem[] = rawAttempts.map((attempt) =>
    mapAttemptToSubmissionItem(
      attempt,
      gradedAttemptIds.has(String(attempt._id))
    )
  );

  return {
    items,
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit) || 1,
  };
}
