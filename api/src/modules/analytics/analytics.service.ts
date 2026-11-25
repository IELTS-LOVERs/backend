import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { buildExamPartLabels } from "../../common/utils/attempt-summary.util.js";
import {
  collectMultiSelectKeys,
  gradeMultiSelectAnswer,
} from "../../common/utils/multi-select.js";
import { matchAnswer } from "../../common/utils/string-normalizer.js";
import { AttemptModel, type IAttemptScores } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { assertOwnership } from "../exams/exam.service.js";
import type { SkillType } from "../questions/question.model.js";
import { UserModel } from "../users/user.model.js";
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

interface PopulatedAnalyticsSection {
  skill: SkillType;
  part: number;
  title: string;
  questionGroups?: Array<{
    groupType?: string;
    questions?: Array<{
      _id: Types.ObjectId | string;
      prompt?: string;
      acceptedAnswers?: string[];
    }>;
  }>;
}

interface AnalyticsAttempt {
  _id: Types.ObjectId;
  answers: { questionId: Types.ObjectId; value: string }[];
  scores: IAttemptScores;
}

export interface StudentProgressQuery {
  studentId?: string;
  limit?: number;
}

function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function averageBand(values: Array<number | null | undefined>): number | null {
  const valid = values.filter(
    (value): value is number => typeof value === "number" && !Number.isNaN(value)
  );

  if (valid.length === 0) return null;

  return roundToOneDecimal(valid.reduce((acc, value) => acc + value, 0) / valid.length);
}

function emptySkillAverages(): ClassSkillAverages {
  return { listening: null, reading: null, writing: null, overall: null };
}

export async function getExamAnalytics(
  examId: string,
  userId: string,
  role: string
): Promise<ExamAnalytics> {
  const exam = await ExamModel.findById(examId);

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  assertOwnership(exam, userId, role);

  let attemptsQuery = AttemptModel.find({
    examId: exam._id,
    status: { $in: ["submitted", "expired"] },
  });
  if (typeof (attemptsQuery as { select?: unknown }).select === "function") {
    attemptsQuery = (attemptsQuery as { select: (p: string) => typeof attemptsQuery }).select(
      "answers scores"
    );
  }
  if (typeof (attemptsQuery as { lean?: unknown }).lean === "function") {
    attemptsQuery = (attemptsQuery as { lean: () => typeof attemptsQuery }).lean();
  }
  const attempts = (await attemptsQuery) as unknown as AnalyticsAttempt[];


  const sectionStats = new Map<string, SectionAccuracy>();
  const questionStats = new Map<string, HardestQuestion>();

  for (const attempt of attempts) {
    for (const section of exam.sections as unknown as PopulatedAnalyticsSection[]) {
      const key = `${section.skill}-${section.part}-${section.title}`;
      const sectionEntry =
        sectionStats.get(key) ??
        ({
          skill: section.skill,
          part: section.part,
          title: section.title,
          totalQuestions: 0,
          answered: 0,
          correct: 0,
          accuracy: 0,
        } satisfies SectionAccuracy);

      const itemsToProcess: Array<{
        _id: Types.ObjectId | string;
        prompt?: string;
        skill: SkillType;
        part: number;
        acceptedAnswers: string[];
        multiSelectKeys?: Set<string>;
        multiSelectSeen?: Set<string>;
      }> = [];

      for (const group of section.questionGroups ?? []) {
        // Multi-answer groups share their key across questions; grade each box
        // against the union and keep a per-group set of claimed letters.
        const multiSelectKeys =
          group.groupType === "multiple_choice_multiple"
            ? collectMultiSelectKeys(group.questions ?? [])
            : undefined;
        const multiSelectSeen = multiSelectKeys ? new Set<string>() : undefined;

        for (const q of group.questions ?? []) {
          itemsToProcess.push({
            _id: q._id,
            prompt: q.prompt,
            skill: section.skill,
            part: section.part,
            acceptedAnswers: q.acceptedAnswers ?? [],
            multiSelectKeys,
            multiSelectSeen,
          });
        }
      }

      for (const question of itemsToProcess) {
        const acceptedAnswers = question.acceptedAnswers ?? [];
        const answer = attempt.answers.find(
          (candidate) => candidate.questionId.toString() === question._id.toString()
        );
        const isCorrect = Boolean(
          answer &&
            (question.multiSelectKeys
              ? gradeMultiSelectAnswer(
                  answer.value,
                  question.multiSelectKeys,
                  question.multiSelectSeen
                )
              : matchAnswer(answer.value, acceptedAnswers))
        );

        sectionEntry.totalQuestions += 1;
        if (answer) sectionEntry.answered += 1;
        if (isCorrect) sectionEntry.correct += 1;

        const questionKey = question._id.toString();
        const questionEntry =
          questionStats.get(questionKey) ??
          ({
            questionId: questionKey,
            prompt: question.prompt ?? "",
            skill: question.skill,
            part: question.part,
            answered: 0,
            correct: 0,
            accuracy: 0,
          } satisfies HardestQuestion);

        if (answer) questionEntry.answered += 1;
        if (isCorrect) questionEntry.correct += 1;

        questionStats.set(questionKey, questionEntry);
      }

      sectionStats.set(key, sectionEntry);
    }
  }

  const sections = [...sectionStats.values()].map((section) => ({
    ...section,
    accuracy: section.answered > 0 ? section.correct / section.answered : 0,
  }));

  const hardestQuestions = [...questionStats.values()]
    .filter((question) => question.answered > 0)
    .map((question) => ({
      ...question,
      accuracy: question.correct / question.answered,
    }))
    .sort((a, b) => a.accuracy - b.accuracy || b.answered - a.answered)
    .slice(0, 10);

  const bandCounts = new Map<number, number>();
  for (const attempt of attempts) {
    const overall = attempt.scores?.overallBand;
    if (typeof overall !== "number" || Number.isNaN(overall)) continue;

    const band = Math.round(overall * 2) / 2;
    bandCounts.set(band, (bandCounts.get(band) ?? 0) + 1);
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
    totalAttempts: attempts.length,
    averageOverallBand: averageBand(
      attempts.map((attempt) => attempt.scores?.overallBand)
    ),
    sections,
    hardestQuestions,
    bandDistribution,
  };
}

export async function getClassAnalytics(
  classId: string,
  userId: string,
  role: string
): Promise<ClassAnalytics> {
  const cls = await ClassModel.findById(classId);

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  if (role !== "admin" && cls.teacherId.toString() !== userId) {
    throw new ForbiddenError("FORBIDDEN", "Người dùng không đủ quyền thực hiện hành động.");
  }

  const studentIds = (cls.students ?? []).map(
    (student) =>
      (student as Types.ObjectId & { _id?: Types.ObjectId })._id ?? (student as Types.ObjectId)
  );

  let studentsQuery = UserModel.find({ _id: { $in: studentIds } });
  if (typeof (studentsQuery as { select?: unknown }).select === "function") {
    studentsQuery = (studentsQuery as { select: (p: string) => typeof studentsQuery }).select("fullName email");
  }
  if (typeof (studentsQuery as { lean?: unknown }).lean === "function") {
    studentsQuery = (studentsQuery as { lean: () => typeof studentsQuery }).lean();
  }
  const students = (await studentsQuery) as unknown as Array<{ _id: Types.ObjectId; fullName?: string; email?: string }>;

  let attemptsQuery = AttemptModel.find({
    studentId: { $in: studentIds },
    status: { $in: ["submitted", "expired"] },
  });
  if (typeof (attemptsQuery as { select?: unknown }).select === "function") {
    attemptsQuery = (attemptsQuery as { select: (p: string) => typeof attemptsQuery }).select("studentId scores");
  }
  if (typeof (attemptsQuery as { lean?: unknown }).lean === "function") {
    attemptsQuery = (attemptsQuery as { lean: () => typeof attemptsQuery }).lean();
  }
  const attempts = (await attemptsQuery) as unknown as (AnalyticsAttempt & {
    studentId: Types.ObjectId;
  })[];

  const rows: ClassStudentRow[] = students.map((student) => {
    const studentAttempts = attempts.filter(
      (attempt) => attempt.studentId.toString() === student._id.toString()
    );

    return {
      student: {
        id: student._id.toString(),
        fullName: student.fullName ?? "",
        email: student.email ?? "",
      },
      attempts: studentAttempts.length,
      listening: averageBand(
        studentAttempts.map((attempt) => attempt.scores?.listeningBand)
      ),
      reading: averageBand(
        studentAttempts.map((attempt) => attempt.scores?.readingBand)
      ),
      writing: averageBand(
        studentAttempts.map((attempt) => attempt.scores?.writingBand)
      ),
      overall: averageBand(
        studentAttempts.map((attempt) => attempt.scores?.overallBand)
      ),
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
  };
}

export async function getStudentProgress(
  currentUser: { id: string; role: string },
  query: StudentProgressQuery
): Promise<StudentProgress> {
  const studentId =
    currentUser.role === "student" ? currentUser.id : query.studentId ?? currentUser.id;

  // FIX-15: a teacher may only inspect students they actually teach (own class
  // or an assignment they created). Admin is unrestricted.
  if (
    currentUser.role === "teacher" &&
    query.studentId &&
    query.studentId !== currentUser.id &&
    !(await canStaffViewStudent(currentUser, query.studentId))
  ) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn chỉ có thể xem tiến độ của học sinh thuộc lớp/bài tập do mình phụ trách."
    );
  }

  if (!mongoose.isValidObjectId(studentId)) {
    throw new BadRequestError(
      "INVALID_STUDENT_ID",
      "Mã học sinh không hợp lệ."
    );
  }

  let studentQuery = UserModel.findById(studentId);
  if (typeof (studentQuery as { select?: unknown }).select === "function") {
    studentQuery = (studentQuery as { select: (p: string) => typeof studentQuery }).select("fullName email role targetBand");
  }
  if (typeof (studentQuery as { lean?: unknown }).lean === "function") {
    studentQuery = (studentQuery as { lean: () => typeof studentQuery }).lean();
  }
  const student = (await studentQuery) as unknown as { _id: Types.ObjectId; role: string; fullName?: string; email?: string; targetBand?: number } | null;

  if (!student || student.role !== "student") {
    throw new NotFoundError("Học sinh không tồn tại.");
  }

  let progressQuery = AttemptModel.find({
    studentId,
    status: { $in: ["submitted", "expired"] },
  });
  if (typeof (progressQuery as { select?: unknown }).select === "function") {
    progressQuery = (progressQuery as { select: (p: string) => typeof progressQuery }).select(
      "_id examId submittedAt scores examKind scoringMode skills questionCount totalPoints correctCount wrongCount blankCount"
    );
  }
  let chainedProgress = progressQuery
    .populate("examId", "title kind scoringMode sections.skill sections.part curriculum")
    .sort({ submittedAt: -1, _id: -1 })
    .limit(query.limit ?? 100);
  if (typeof (chainedProgress as { lean?: unknown }).lean === "function") {
    chainedProgress = (chainedProgress as { lean: () => typeof chainedProgress }).lean();
  }
  const rawAttempts = (await chainedProgress) as unknown as Array<{
    _id: Types.ObjectId;
    examId: unknown;
    submittedAt?: Date;
    scores?: IAttemptScores;
    examKind?: "practice" | "mock";
    scoringMode?: "band" | "raw";
    skills?: string[];
    questionCount?: number;
    totalPoints?: number;
    correctCount?: number;
    wrongCount?: number;
    blankCount?: number;
  }>;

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
      listening: attempt.scores?.listeningBand ?? null,
      reading: attempt.scores?.readingBand ?? null,
      writing: attempt.scores?.writingBand ?? null,
      overall: attempt.scores?.overallBand ?? null,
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
    };
  });

  const latest = emptySkillAverages();
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (latest.listening === null && point.listening !== null) latest.listening = point.listening;
    if (latest.reading === null && point.reading !== null) latest.reading = point.reading;
    if (latest.writing === null && point.writing !== null) latest.writing = point.writing;
    if (latest.overall === null && point.overall !== null) latest.overall = point.overall;
  }

  const targetBand = student.targetBand ?? null;
  const deltaFromTarget =
    targetBand !== null && latest.overall !== null
      ? roundToOneDecimal(latest.overall - targetBand)
      : null;

  return {
    studentId,
    student: {
      id: student._id.toString(),
      fullName: student.fullName ?? "",
      email: student.email ?? "",
    },
    targetBand,
    latest,
    deltaFromTarget,
    points,
  };
}
