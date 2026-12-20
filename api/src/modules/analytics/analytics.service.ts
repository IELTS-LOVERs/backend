import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { isOpenEndedSkill } from "../../common/utils/exam-points.util.js";
import { resolveGraderScope } from "../../common/utils/grader-scope.util.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { buildExamPartLabels } from "../../common/utils/attempt-summary.util.js";
import { shouldHideEntranceMilestoneForStudent } from "../../common/utils/score-visibility.util.js";
import { buildResultDetails } from "../attempts/attempt-grading.js";
import { countsTowardMockBand } from "../attempts/attempt-band.util.js";
import { resolveHiddenAssignmentIdsForStudent } from "../attempts/attempt-visibility.util.js";
import { resolveHiddenPlacementAttemptIdsForStudent } from "../placement/placement-result.model.js";
import {
  AttemptModel,
  OUTCOME_EXCLUDED_REVIEW_STATUSES,
  type IAttemptResultDetail,
  type IAttemptScores,
} from "../attempts/attempt.model.js";
import type { RawExamObject } from "../attempts/attempt.types.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { assertOwnership } from "../exams/exam.service.js";
import type { SkillType } from "../questions/question.model.js";
import { computeExamDeadlineMeta } from "../users/student-tracking.util.js";
import { UserModel, type IMilestoneTestEntry, type TeacherMode } from "../users/user.model.js";
import { serializeMilestoneTests } from "../users/user.serializer.js";
import { getStudentIntelligence, summarizeMastery } from "./student-intelligence.js";
import { getClassIntelligence, type ClassAnalyticsRange, type ClassLearningAttempt } from "./class-intelligence.js";
import type {
  BandDistributionBucket,
  ClassAnalytics,
  ClassSkillAverages,
  ClassStudentRow,
  ExamAnalytics,
  HardestQuestion,
  SectionAccuracy,
  StudentProgress,
  StudentProgressPoint,
} from "./analytics.model.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

interface AnalyticsExamAttempt {
  _id?: Types.ObjectId;
  answers?: { questionId: Types.ObjectId; value: string }[];
  resultDetails?: IAttemptResultDetail[];
  scores?: IAttemptScores;
  correctCount?: number;
  totalPoints?: number;
  startedAt?: Date;
  submittedAt?: Date;
  examKind?: "mock" | "practice";
  scoringMode?: "band" | "raw";
}

interface SkillAccumulator {
  sum: number;
  count: number;
}

interface StudentScoreAccumulator {
  attempts: number;
  listening: SkillAccumulator;
  reading: SkillAccumulator;
  writing: SkillAccumulator;
  overall: SkillAccumulator;
}

export interface StudentProgressQuery {
  studentId?: string;
  limit?: number;
}

function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function emptySkillAverages(): ClassSkillAverages {
  return { listening: null, reading: null, writing: null, overall: null };
}

function averageBand(values: Array<number | null | undefined>): number | null {
  const valid = values.filter(
    (value): value is number => typeof value === "number" && !Number.isNaN(value)
  );

  if (valid.length === 0) return null;

  return roundToOneDecimal(valid.reduce((acc, value) => acc + value, 0) / valid.length);
}

function addBandToAccumulator(
  acc: SkillAccumulator,
  value: number | null | undefined
): void {
  if (typeof value === "number" && !Number.isNaN(value)) {
    acc.sum += value;
    acc.count += 1;
  }
}

function averageFromAccumulator(acc: SkillAccumulator | undefined): number | null {
  if (!acc || acc.count === 0) return null;
  return roundToOneDecimal(acc.sum / acc.count);
}

export async function getExamAnalytics(
  examId: string,
  userId: string,
  role: string,
  classId?: string
): Promise<ExamAnalytics> {
  return analyzeExam(examId, { userId, role, classId });
}

export async function getAssignmentExamAnalytics(examId: string, assignmentId: Types.ObjectId, studentIds: string[]) {
  return analyzeExam(examId, { assignmentId, studentIds });
}

async function analyzeExam(examId: string, scope:
  { userId: string; role: string; classId?: string } |
  { assignmentId: Types.ObjectId; studentIds: string[] }
): Promise<ExamAnalytics> {
  if (!OBJECT_ID_REGEX.test(examId)) {
    throw new BadRequestError("INVALID_EXAM_ID", "Mã đề thi không hợp lệ.");
  }

  const exam = (await ExamModel.findById(examId)
    .select(
      "title status createdBy kind scoringMode sections.skill sections.part sections.title sections.questionGroups._id sections.questionGroups.groupType sections.questionGroups.config sections.questionGroups.questions._id sections.questionGroups.questions.questionNumber sections.questionGroups.questions.prompt sections.questionGroups.questions.acceptedAnswers sections.questionGroups.questions.points"
    )
    .lean()) as
    | (RawExamObject & {
        status: string;
        createdBy: Types.ObjectId | string;
        kind?: "mock" | "practice";
        scoringMode?: "band" | "raw";
      })
    | null;

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  let attemptScope: Record<string, unknown> = {};
  if ("userId" in scope) {
    assertOwnership(exam as unknown as Parameters<typeof assertOwnership>[0], scope.userId, scope.role);
    if (scope.classId) attemptScope = {
      studentId: { $in: await getExamClassStudents(scope.classId, scope.userId, scope.role) },
    };
  } else {
    attemptScope = { assignmentId: scope.assignmentId, studentId: { $in: scope.studentIds } };
  }

  const examObj: RawExamObject = exam;

  const sectionStats = new Map<string, SectionAccuracy>();
  const questionMetaMap = new Map<
    string,
    {
      skill: SkillType; part: number; sectionKey: string; prompt: string;
      questionNumber?: number; groupType?: string; acceptedAnswer?: string;
    }
  >();
  const singleSectionCountBySkill = new Map<SkillType, number>();
  const singleSectionKeyBySkill = new Map<SkillType, string>();
  const openEndedQuestionIds = new Set<string>();

  for (const section of examObj.sections ?? []) {
    if (isOpenEndedSkill(section.skill)) {
      for (const group of section.questionGroups ?? []) {
        for (const q of group.questions ?? []) {
          if (q._id) {
            openEndedQuestionIds.add(q._id.toString());
          }
        }
      }
      continue;
    }

    const sectionKey = `${section.skill}-${section.part}-${section.title}`;
    if (!sectionStats.has(sectionKey)) {
      sectionStats.set(sectionKey, {
        skill: section.skill,
        part: section.part,
        title: section.title,
        totalQuestions: 0,
        answered: 0,
        correct: 0,
        accuracy: 0,
      });
      const count = (singleSectionCountBySkill.get(section.skill) ?? 0) + 1;
      singleSectionCountBySkill.set(section.skill, count);
      if (count === 1) {
        singleSectionKeyBySkill.set(section.skill, sectionKey);
      } else {
        singleSectionKeyBySkill.delete(section.skill);
      }
    }

    for (const group of section.questionGroups ?? []) {
      for (const q of group.questions ?? []) {
        if (!q._id) continue;
        questionMetaMap.set(q._id.toString(), {
          skill: section.skill,
          part: section.part,
          sectionKey,
          prompt: q.prompt ?? "",
          questionNumber: q.questionNumber,
          groupType: group.groupType,
          acceptedAnswer: q.acceptedAnswers?.[0],
        });
      }
    }
  }

  const attemptsCursor = AttemptModel.find({
    examId: exam._id,
    status: { $in: ["submitted", "expired"] },
    "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
    ...attemptScope,
  })
    .select("_id scores resultDetails answers correctCount examKind scoringMode totalPoints startedAt submittedAt")
    .lean()
    .cursor() as AsyncIterable<AnalyticsExamAttempt>;

  const questionStats = new Map<string, HardestQuestion & {
    opportunities: DiscriminationSample[];
    wrongAnswers: Map<string, { value: string; count: number }>;
  }>();
  const bandCounts = new Map<number, number>();
  let totalAttempts = 0;
  let overallBandSum = 0;
  let overallBandCount = 0;
  let durationSum = 0;
  let durationSamples = 0;
  let blankSum = 0;
  let blankSamples = 0;
  const practiceBins = [0, 0, 0, 0];

  for await (const attempt of attemptsCursor) {
    totalAttempts += 1;

    const rawMode = exam.kind === "practice" || exam.scoringMode === "raw" ||
      attempt.examKind === "practice" || attempt.scoringMode === "raw";
    const overall = rawMode ? undefined : attempt.scores?.overallBand;
    if (typeof overall === "number" && !Number.isNaN(overall)) {
      overallBandSum += overall;
      overallBandCount += 1;
      const band = Math.round(overall * 2) / 2;
      bandCounts.set(band, (bandCounts.get(band) ?? 0) + 1);
    }

    const details =
      Array.isArray(attempt.resultDetails) && attempt.resultDetails.length > 0
        ? attempt.resultDetails
        : buildResultDetails(examObj, attempt.answers ?? []).details;
    const raw = (attempt.scores?.listeningRaw ?? 0) + (attempt.scores?.readingRaw ?? 0);
    if (attempt.startedAt && attempt.submittedAt) {
      durationSum += Math.max(0, (+attempt.submittedAt - +attempt.startedAt) / 1000);
      durationSamples += 1;
    }
    const objective = details.filter(
      (row) =>
        !isOpenEndedSkill(row.skill) &&
        !row.groupType?.startsWith("writing") &&
        !row.groupType?.startsWith("speaking")
    );
    if (objective.length) {
      blankSum += objective.filter((row) => !row.studentAnswer?.trim()).length / objective.length * 100;
      blankSamples += 1;
    }
    if (rawMode && attempt.totalPoints && attempt.totalPoints > 0) {
      practiceBins[Math.max(0, Math.min(3, Math.floor(raw / attempt.totalPoints * 5) - 1))] += 1;
    }
    const rank = {
      rankScore: overall,
      raw,
      objectiveRank: rawMode && attempt.totalPoints && attempt.totalPoints > 0 ? raw / attempt.totalPoints : raw,
      submittedAt: attempt.submittedAt ?? attempt.startedAt,
      correctCount: attempt.correctCount ?? details.filter((item) => item.isCorrect).length,
      id: attempt._id?.toString() ?? String(totalAttempts),
    };
    const countedIds = new Set<string>();

    for (const detail of details) {
      const qId = detail.questionId ? detail.questionId.toString() : "";
      if (!qId || countedIds.has(qId)) continue;
      countedIds.add(qId);

      if (
        isOpenEndedSkill(detail.skill) ||
        detail.groupType?.startsWith("writing") ||
        detail.groupType?.startsWith("speaking") ||
        openEndedQuestionIds.has(qId)
      ) {
        continue;
      }

      const meta = questionMetaMap.get(qId);
      const skill: SkillType | undefined =
        meta?.skill ??
        (detail.skill === "listening" || detail.skill === "reading"
          ? detail.skill
          : undefined);
      if (!skill) continue;

      const answered =
        detail.studentAnswer !== null &&
        detail.studentAnswer !== undefined &&
        detail.studentAnswer.trim() !== "";
      const isCorrect = answered && Boolean(detail.isCorrect);

      const sectionKey = meta?.sectionKey ?? singleSectionKeyBySkill.get(skill);
      if (sectionKey) {
        const sectionEntry = sectionStats.get(sectionKey);
        if (sectionEntry) {
          sectionEntry.totalQuestions += 1;
          if (answered) sectionEntry.answered += 1;
          if (isCorrect) sectionEntry.correct += 1;
        }
      }

      const existingQuestion =
        questionStats.get(qId) ??
        ({
          questionId: qId,
          prompt: detail.prompt || meta?.prompt || "",
          skill,
          part: meta?.part ?? 1,
          questionNumber: detail.questionNumber ?? meta?.questionNumber,
          groupType: detail.groupType ?? meta?.groupType,
          acceptedAnswer: detail.acceptedAnswers?.[0] ?? meta?.acceptedAnswer ?? "",
          answered: 0,
          correct: 0,
          accuracy: 0,
          opportunities: [],
          wrongAnswers: new Map<string, { value: string; count: number }>(),
        });

      if (answered) existingQuestion.answered += 1;
      if (isCorrect) existingQuestion.correct += 1;
      existingQuestion.opportunities.push({ ...rank, correct: isCorrect });
      if (answered && !isCorrect && detail.studentAnswer) {
        const value = detail.studentAnswer.trim();
        const key = value.toLocaleLowerCase("vi");
        const wrong = existingQuestion.wrongAnswers.get(key);
        existingQuestion.wrongAnswers.set(key, { value: wrong?.value ?? value, count: (wrong?.count ?? 0) + 1 });
      }
      questionStats.set(qId, existingQuestion);
    }
  }

  const sections =
    totalAttempts === 0
      ? []
      : [...sectionStats.values()].map((section) => ({
          ...section,
          accuracy: section.totalQuestions > 0 ? section.correct / section.totalQuestions : 0,
        }));

  const allQuestionsAnalysis: HardestQuestion[] = [...questionStats.values()]
    .map(({ opportunities, wrongAnswers, ...question }): HardestQuestion => {
      const totalSubmitted = opportunities.length;
      const blankCount = totalSubmitted - question.answered;
      const wrongCount = question.answered - question.correct;
      const topWrong = [...wrongAnswers.values()].sort((a, b) =>
        b.count - a.count || a.value.localeCompare(b.value, "vi")
      )[0];
      const discriminationIndex = computeDiscriminationIndex(opportunities);
      return {
        ...question,
        totalSubmitted,
        blankCount,
        wrongCount,
        accuracy: question.correct / totalSubmitted,
        accuracyPct: Math.round(question.correct / totalSubmitted * 100),
        wrongRatePct: Math.round((wrongCount + blankCount) / totalSubmitted * 100),
        blankRatePct: Math.round(blankCount / totalSubmitted * 100),
        topWrongAnswer: topWrong ? {
          ...topWrong, pct: roundToOneDecimal(topWrong.count / totalSubmitted * 100),
        } : null,
        discriminationIndex,
        discriminationFlag: discriminationIndex === null ? null
          : discriminationIndex >= 0.3 ? "good"
          : discriminationIndex > 0 ? "moderate" : "poor_review_key",
      };
    })
    .sort((a, b) => a.accuracy - b.accuracy || b.answered - a.answered);
  const hardestQuestions = allQuestionsAnalysis.slice(0, 10);
  const mastery = new Map<string, Parameters<typeof summarizeMastery>[0]>();
  for (const row of allQuestionsAnalysis) {
    if (
      !row.groupType ||
      !row.totalSubmitted ||
      isOpenEndedSkill(row.skill) ||
      (row.skill !== "listening" && row.skill !== "reading")
    ) {
      continue;
    }
    const key = `${row.skill}:${row.groupType}`;
    const counts = mastery.get(key) ?? {
      skill: row.skill, groupType: row.groupType, totalQuestions: 0, correctCount: 0,
      wrongCount: 0, blankCount: 0, recent: [],
    };
    counts.totalQuestions += row.totalSubmitted;
    counts.correctCount += row.correct;
    counts.wrongCount += row.wrongCount ?? 0;
    counts.blankCount += row.blankCount ?? 0;
    mastery.set(key, counts);
  }

  const bandDistribution: BandDistributionBucket[] = [...bandCounts.entries()]
    .map(([band, count]) => ({ band, count }))
    .sort((a, b) => a.band - b.band);

  return {
    exam: {
      id: exam._id.toString(),
      title: exam.title,
      status: exam.status,
    },
    totalAttempts,
    totalSubmittedAttempts: totalAttempts,
    examKind: exam.kind ?? "mock",
    averageOverallBand:
      overallBandCount > 0
        ? roundToOneDecimal(overallBandSum / overallBandCount)
        : null,
    sections,
    hardestQuestions,
    allQuestionsAnalysis,
    bandDistribution,
    avgDurationSeconds: durationSamples ? Math.round(durationSum / durationSamples) : null,
    avgBlankRatePct: blankSamples ? roundToOneDecimal(blankSum / blankSamples) : null,
    practiceDistribution: ["<40%", "40–59%", "60–79%", "80–100%"]
      .map((bucket, index) => ({ bucket, count: practiceBins[index] })),
    groupTypeBreakdown: [...mastery.values()].map(summarizeMastery).sort((a, b) => a.accuracyPct - b.accuracyPct),
  };
}

async function getExamClassStudents(classId: string, userId: string, role: string) {
  const cls = await ClassModel.findById(classId).select("teacherId students").lean();
  if (!cls) throw new NotFoundError("Lớp học không tồn tại.");
  if (role !== "admin" && cls.teacherId.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền phân tích lớp học này.");
  }
  return cls.students;
}

type DiscriminationSample = {
  rankScore?: number; raw: number; objectiveRank?: number;
  submittedAt?: Date; correctCount: number; id: string; correct: boolean;
};

export function computeDiscriminationIndex(samples: ReadonlyArray<DiscriminationSample>): number | null {
  if (samples.length < 6) return null;
  const count = Math.max(2, Math.ceil(samples.length * 0.27));
  const rankByBand = samples.every(({ rankScore }) => rankScore !== undefined);
  const ranked = [...samples].sort((a, b) =>
    (rankByBand ? (b.rankScore ?? 0) - (a.rankScore ?? 0) : 0)
    || (b.objectiveRank ?? b.raw) - (a.objectiveRank ?? a.raw) || b.correctCount - a.correctCount
    || (a.submittedAt?.getTime() ?? 0) - (b.submittedAt?.getTime() ?? 0) || a.id.localeCompare(b.id));
  const rate = (items: typeof ranked) => items.filter(({ correct }) => correct).length / count;
  return Math.round((rate(ranked.slice(0, count)) - rate(ranked.slice(-count))) * 100) / 100;
}

export async function getClassAnalytics(
  classId: string,
  userId: string,
  role: string,
  range: ClassAnalyticsRange = "all",
  teacherMode?: TeacherMode
): Promise<ClassAnalytics> {
  if (!OBJECT_ID_REGEX.test(classId)) {
    throw new BadRequestError("INVALID_CLASS_ID", "Mã lớp học không hợp lệ.");
  }

  const cls = (await ClassModel.findById(classId)
    .select("name code teacherId students targetBand")
    .lean()) as {
    _id: Types.ObjectId;
    name: string;
    code: string;
    teacherId: Types.ObjectId | string;
    targetBand?: number;
    students?: Array<Types.ObjectId | { _id?: Types.ObjectId }>;
  } | null;

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  if (role === "teacher" && teacherMode === "grader") {
    const scope = await resolveGraderScope(userId);
    const allowed =
      scope.mode === "grader"
        ? scope.classIds.some((id) => id.toString() === cls._id.toString())
        : cls.teacherId.toString() === userId;
    if (!allowed) {
      throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
    }
  } else if (role !== "admin" && cls.teacherId.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
  }

  const studentIds = (cls.students ?? []).map(
    (student) =>
      (student as Types.ObjectId & { _id?: Types.ObjectId })._id ?? (student as Types.ObjectId)
  );

  if (studentIds.length === 0) {
    return {
      class: {
        id: cls._id.toString(),
        name: cls.name,
        code: cls.code,
      },
      totalStudents: 0,
      classAverages: emptySkillAverages(),
      students: [],
      targetBand: cls.targetBand ?? null,
      assignmentSeries: [], weeklySeries: [], bandHistogram: [], groupTypeBottlenecks: [],
      writingCriteriaAverage: null, speakingAverage: null, studentQuadrants: [],
    };
  }

  const students = (await UserModel.find({ _id: { $in: studentIds } })
    .select("fullName email targetBand")
    .lean()) as Array<{
    _id: Types.ObjectId;
    fullName?: string;
    email?: string;
    targetBand?: number;
  }>;

  const attemptsCursor = AttemptModel.find({
    studentId: { $in: studentIds },
    status: { $in: ["submitted", "expired"] },
    "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
  })
    .select("_id studentId examId assignmentId status submittedAt isLateSubmission examKind examPurpose scoringMode totalPoints scores resultDetails")
    .populate("examId", "kind purpose scoringMode")
    .lean()
    .cursor() as AsyncIterable<ClassLearningAttempt>;

  const scoreMap = new Map<string, StudentScoreAccumulator>();
  const history: ClassLearningAttempt[] = [];
  for await (const attempt of attemptsCursor) {
    if (!attempt.studentId) continue;
    history.push(attempt);
  }
  history.sort((a, b) => (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0));
  for (const attempt of history) {
    const sId = attempt.studentId.toString();
    let acc = scoreMap.get(sId);
    if (!acc) {
      acc = {
        attempts: 0,
        listening: { sum: 0, count: 0 },
        reading: { sum: 0, count: 0 },
        writing: { sum: 0, count: 0 },
        overall: { sum: 0, count: 0 },
      };
      scoreMap.set(sId, acc);
    }
    acc.attempts += 1;
    if (!countsTowardMockBand(attempt)) continue;
    if (acc.listening.count < 3) addBandToAccumulator(acc.listening, attempt.scores?.listeningBand);
    if (acc.reading.count < 3) addBandToAccumulator(acc.reading, attempt.scores?.readingBand);
    if (acc.writing.count < 3) addBandToAccumulator(acc.writing, attempt.scores?.writingBand);
    if (acc.overall.count < 3) addBandToAccumulator(acc.overall, attempt.scores?.overallBand);
  }

  const rows: ClassStudentRow[] = students.map((student) => {
    const sId = student._id.toString();
    const acc = scoreMap.get(sId);

    return {
      student: {
        id: sId,
        fullName: student.fullName ?? "",
        email: student.email ?? "",
      },
      attempts: acc?.attempts ?? 0,
      listening: averageFromAccumulator(acc?.listening),
      reading: averageFromAccumulator(acc?.reading),
      writing: averageFromAccumulator(acc?.writing),
      overall: averageFromAccumulator(acc?.overall),
    };
  });

  return {
    class: {
      id: cls._id.toString(),
      name: cls.name,
      code: cls.code,
    },
    totalStudents: students.length,
    classAverages: {
      listening: averageBand(rows.map((row) => row.listening)),
      reading: averageBand(rows.map((row) => row.reading)),
      writing: averageBand(rows.map((row) => row.writing)),
      overall: averageBand(rows.map((row) => row.overall)),
    },
    students: rows,
    ...await getClassIntelligence(classId, students, history, cls.targetBand ?? null, range),
  };
}

export async function getStudentProgress(
  currentUser: { id: string; role: string; teacherMode?: TeacherMode },
  query: StudentProgressQuery
): Promise<StudentProgress> {
  let studentId: string;
  if (currentUser.role === "student") {
    studentId = currentUser.id;
  } else {
    const requestedStudentId = query.studentId?.trim();
    if (!requestedStudentId) {
      throw new BadRequestError(
        "STUDENT_ID_REQUIRED",
        "Cần truyền studentId để xem tiến độ học sinh."
      );
    }
    studentId = requestedStudentId;
  }

  if (!OBJECT_ID_REGEX.test(studentId)) {
    throw new BadRequestError(
      "INVALID_STUDENT_ID",
      "Mã học sinh không hợp lệ."
    );
  }

  // FIX-15: a teacher may only inspect students they actually teach (own class
  // or an assignment they created). Admin is unrestricted.
  if (
    currentUser.role === "teacher" &&
    studentId !== currentUser.id &&
    !(await canStaffViewStudent(currentUser, studentId))
  ) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn chỉ có thể xem tiến độ của học sinh thuộc lớp/bài tập do mình phụ trách."
    );
  }

  const isGrader =
    currentUser.role === "teacher" && currentUser.teacherMode === "grader";
  const isStudent = currentUser.role === "student";
  const canViewInternalTracking = !isGrader && !isStudent;

  const student = (await UserModel.findById(studentId)
    .select(
      isGrader
        ? "fullName email role targetBand examDate classLevelLabel milestoneTests"
        : "fullName email role targetBand examDate phone parentPhone classLevelLabel milestoneTests" +
          (canViewInternalTracking ? " tuitionFee academicNotes" : "")
    )
    .lean()) as {
    _id: Types.ObjectId;
    role: string;
    fullName?: string;
    email?: string;
    targetBand?: number;
    examDate?: Date;
    phone?: string;
    parentPhone?: string;
    classLevelLabel?: string;
    tuitionFee?: string;
    academicNotes?: string;
    milestoneTests?: IMilestoneTestEntry[];
  } | null;

  if (!student || student.role !== "student") {
    throw new NotFoundError("Học sinh không tồn tại.");
  }

  const rawAttempts = (await AttemptModel.find({
    studentId,
    status: { $in: ["submitted", "expired"] },
  })
    .select(
      "_id examId assignmentId startedAt submittedAt scores examKind examPurpose scoringMode skills questionCount totalPoints correctCount wrongCount blankCount antiCheatReview"
    )
    .populate("examId", "title kind purpose scoringMode sections.skill sections.part curriculum")
    .sort({ submittedAt: -1, _id: -1 })
    .limit(query.limit ?? 100)
    .lean()) as unknown as Array<{
    _id: Types.ObjectId;
    examId: unknown;
    assignmentId?: Types.ObjectId | null;
    startedAt?: Date;
    submittedAt?: Date;
    scores?: IAttemptScores;
    examKind?: "practice" | "mock";
    examPurpose?: "standard" | "placement";
    scoringMode?: "band" | "raw";
    skills?: string[];
    questionCount?: number;
    totalPoints?: number;
    correctCount?: number;
    wrongCount?: number;
    blankCount?: number;
    antiCheatReview?: { status: string };
  }>;
  const hiddenIds = currentUser.role === "student" ? await resolveHiddenAssignmentIdsForStudent(studentId) : [];
  const hiddenAssignmentIds = new Set(hiddenIds);
  const hasPlacementAttempt = rawAttempts.some(
    (a) =>
      a.examPurpose === "placement" ||
      (a.examId as { purpose?: string } | null)?.purpose === "placement"
  );
  const hiddenPlacementAttemptIds =
    currentUser.role === "student" &&
    (hasPlacementAttempt || mongoose.connection.readyState === 1)
      ? await resolveHiddenPlacementAttemptIdsForStudent(studentId)
      : new Set<string>();
  const intelligence = await getStudentIntelligence(
    studentId,
    hiddenIds,
    student.targetBand ?? null,
    student.examDate,
    { excludeHiddenPlacement: currentUser.role === "student" }
  );

  // Sort chronologically (oldest -> newest) among the latest N attempts so trend charts flow left-to-right.
  const attempts = [...rawAttempts].sort((a, b) => {
    const tA = a.submittedAt ? new Date(a.submittedAt).getTime() : 0;
    const tB = b.submittedAt ? new Date(b.submittedAt).getTime() : 0;
    return tA - tB;
  });

  const points: StudentProgressPoint[] = attempts.map((attempt) => {
    const exam = attempt.examId as unknown as {
      _id?: Types.ObjectId;
      title?: string;
      kind?: "practice" | "mock";
      scoringMode?: "band" | "raw";
      sections?: Array<{ skill?: string; part?: number }>;
      curriculum?: { part?: number };
    } | null;

    const examKind = attempt.examKind ?? exam?.kind;
    const scoringMode =
      examKind === "practice" ? "raw" : (attempt.scoringMode ?? exam?.scoringMode);
    if (
      (attempt.assignmentId && hiddenAssignmentIds.has(attempt.assignmentId.toString())) ||
      hiddenPlacementAttemptIds.has(attempt._id.toString()) ||
      OUTCOME_EXCLUDED_REVIEW_STATUSES.some((status) => status === attempt.antiCheatReview?.status)
    ) {
      return {
        attemptId: attempt._id.toString(),
        examId: exam?._id?.toString() ?? null,
        examTitle: exam?.title ?? "",
        submittedAt: attempt.submittedAt ?? null,
        listening: null,
        reading: null,
        writing: null,
        overall: null,
        examKind,
        scoringMode,
        showScore: false,
      };
    }
    const rawScore =
      attempt.scores?.listeningRaw !== undefined || attempt.scores?.readingRaw !== undefined
        ? (attempt.scores?.listeningRaw ?? 0) + (attempt.scores?.readingRaw ?? 0)
        : undefined;
    const totalPoints = attempt.totalPoints;
    const percentage =
      rawScore !== undefined && totalPoints && totalPoints > 0
        ? Math.round((rawScore / totalPoints) * 100)
        : undefined;
    const partLabels = exam?.sections
      ? buildExamPartLabels(exam.sections, exam.curriculum?.part)
      : undefined;

    return {
      attemptId: attempt._id.toString(),
      examId: exam?._id ? exam._id.toString() : null,
      examTitle: exam?.title ?? "",
      submittedAt: attempt.submittedAt ?? null,
      listening: scoringMode === "raw" ? null : attempt.scores?.listeningBand ?? null,
      reading: scoringMode === "raw" ? null : attempt.scores?.readingBand ?? null,
      writing: attempt.scores?.writingBand ?? null,
      overall: scoringMode === "raw" ? null : attempt.scores?.overallBand ?? null,
      ...(examKind ? { examKind } : {}),
      ...(scoringMode ? { scoringMode } : {}),
      ...(attempt.skills && attempt.skills.length > 0 ? { skills: attempt.skills } : {}),
      ...(partLabels && partLabels.length > 0 ? { partLabels } : {}),
      ...(attempt.correctCount !== undefined ? { correctCount: attempt.correctCount } : {}),
      ...(attempt.wrongCount !== undefined ? { wrongCount: attempt.wrongCount } : {}),
      ...(attempt.blankCount !== undefined ? { blankCount: attempt.blankCount } : {}),
      ...(attempt.questionCount !== undefined ? { questionCount: attempt.questionCount } : {}),
      ...(rawScore !== undefined ? { rawScore } : {}),
      ...(totalPoints !== undefined ? { totalPoints } : {}),
      ...(percentage !== undefined ? { percentage } : {}),
      ...(attempt.startedAt && attempt.submittedAt ? { durationSeconds:
        Math.max(0, Math.round((+attempt.submittedAt - +attempt.startedAt) / 1000)),
      } : {}),
    };
  });

  const latest = emptySkillAverages();
  for (let index = points.length - 1; index >= 0; index -= 1) {
    if (!countsTowardMockBand(attempts[index])) continue;
    const point = points[index];
    if (latest.listening === null && point.listening !== null) latest.listening = point.listening;
    if (latest.reading === null && point.reading !== null) latest.reading = point.reading;
    if (latest.writing === null && point.writing !== null) latest.writing = point.writing;
    if (latest.overall === null && point.overall !== null) latest.overall = point.overall;
  }

  const examMeta = computeExamDeadlineMeta(student.examDate);
  const milestones = serializeMilestoneTests(student.milestoneTests);
  const hideEntrance = isStudent && milestones.some((entry) => entry.milestoneKey === "entrance") &&
    await shouldHideEntranceMilestoneForStudent(studentId);

  return {
    studentId,
    student: {
      id: student._id.toString(),
      fullName: student.fullName ?? "",
      email: student.email ?? "",
    },
    studentTracking: {
      phone: isGrader ? null : (student.phone ?? null),
      parentPhone: isGrader ? null : (student.parentPhone ?? null),
      classLevelLabel: student.classLevelLabel ?? null,
      targetBand: student.targetBand ?? null,
      examDate: student.examDate ?? null,
      daysToExam: examMeta.daysToExam,
      isExamWithinTwoMonths: examMeta.isExamWithinTwoMonths,
      tuitionFee: canViewInternalTracking ? (student.tuitionFee ?? null) : null,
      academicNotes: canViewInternalTracking ? (student.academicNotes ?? null) : null,
      milestoneTests: hideEntrance ? milestones.filter((entry) => entry.milestoneKey !== "entrance") : milestones,
    },
    latest,
    points,
    ...intelligence,
  };
}
