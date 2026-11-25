import type { Types } from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { buildExamPartLabels } from "../../common/utils/attempt-summary.util.js";
import { buildResultDetails } from "../attempts/attempt-grading.js";
import {
  AttemptModel,
  type IAttemptResultDetail,
  type IAttemptScores,
} from "../attempts/attempt.model.js";
import type { RawExamObject } from "../attempts/attempt.types.js";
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

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

interface AnalyticsExamAttempt {
  _id?: Types.ObjectId;
  answers?: { questionId: Types.ObjectId; value: string }[];
  resultDetails?: IAttemptResultDetail[];
  scores?: IAttemptScores;
}

interface ClassAttemptDoc {
  studentId: Types.ObjectId;
  scores?: IAttemptScores;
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
  role: string
): Promise<ExamAnalytics> {
  if (!OBJECT_ID_REGEX.test(examId)) {
    throw new BadRequestError("INVALID_EXAM_ID", "Mã đề thi không hợp lệ.");
  }

  const exam = (await ExamModel.findById(examId)
    .select(
      "title status createdBy sections.skill sections.part sections.title sections.questionGroups._id sections.questionGroups.groupType sections.questionGroups.config sections.questionGroups.questions._id sections.questionGroups.questions.questionNumber sections.questionGroups.questions.prompt sections.questionGroups.questions.acceptedAnswers sections.questionGroups.questions.points"
    )
    .lean()) as
    | (RawExamObject & {
        status: string;
        createdBy: Types.ObjectId | string;
      })
    | null;

  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  assertOwnership(exam as unknown as Parameters<typeof assertOwnership>[0], userId, role);

  const examObj: RawExamObject = exam;

  const sectionStats = new Map<string, SectionAccuracy>();
  const questionMetaMap = new Map<
    string,
    { skill: SkillType; part: number; sectionKey: string; prompt: string }
  >();
  const singleSectionCountBySkill = new Map<SkillType, number>();
  const singleSectionKeyBySkill = new Map<SkillType, string>();
  const writingQuestionIds = new Set<string>();

  for (const section of examObj.sections ?? []) {
    if (section.skill === "writing") {
      for (const group of section.questionGroups ?? []) {
        for (const q of group.questions ?? []) {
          if (q._id) {
            writingQuestionIds.add(q._id.toString());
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
        });
      }
    }
  }

  const attemptsCursor = AttemptModel.find({
    examId: exam._id,
    status: { $in: ["submitted", "expired"] },
  })
    .select("scores resultDetails answers")
    .lean()
    .cursor() as AsyncIterable<AnalyticsExamAttempt>;

  const questionStats = new Map<string, HardestQuestion>();
  const bandCounts = new Map<number, number>();
  let totalAttempts = 0;
  let overallBandSum = 0;
  let overallBandCount = 0;

  for await (const attempt of attemptsCursor) {
    totalAttempts += 1;

    const overall = attempt.scores?.overallBand;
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

    for (const detail of details) {
      const qId = detail.questionId ? detail.questionId.toString() : "";
      if (!qId) continue;

      if (
        detail.skill === "writing" ||
        detail.groupType?.startsWith("writing") ||
        writingQuestionIds.has(qId)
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
      const isCorrect = Boolean(detail.isCorrect);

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
          answered: 0,
          correct: 0,
          accuracy: 0,
        } satisfies HardestQuestion);

      if (answered) existingQuestion.answered += 1;
      if (isCorrect) existingQuestion.correct += 1;
      questionStats.set(qId, existingQuestion);
    }
  }

  const sections =
    totalAttempts === 0
      ? []
      : [...sectionStats.values()].map((section) => ({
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
    averageOverallBand:
      overallBandCount > 0
        ? roundToOneDecimal(overallBandSum / overallBandCount)
        : null,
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
  if (!OBJECT_ID_REGEX.test(classId)) {
    throw new BadRequestError("INVALID_CLASS_ID", "Mã lớp học không hợp lệ.");
  }

  const cls = (await ClassModel.findById(classId)
    .select("name code teacherId students")
    .lean()) as {
    _id: Types.ObjectId;
    name: string;
    code: string;
    teacherId: Types.ObjectId | string;
    students?: Array<Types.ObjectId | { _id?: Types.ObjectId }>;
  } | null;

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
    };
  }

  const students = (await UserModel.find({ _id: { $in: studentIds } })
    .select("fullName email")
    .lean()) as Array<{
    _id: Types.ObjectId;
    fullName?: string;
    email?: string;
  }>;

  const attemptsCursor = AttemptModel.find({
    studentId: { $in: studentIds },
    status: { $in: ["submitted", "expired"] },
  })
    .select("studentId scores")
    .lean()
    .cursor() as AsyncIterable<ClassAttemptDoc>;

  const scoreMap = new Map<string, StudentScoreAccumulator>();

  for await (const attempt of attemptsCursor) {
    if (!attempt.studentId) continue;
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
    addBandToAccumulator(acc.listening, attempt.scores?.listeningBand);
    addBandToAccumulator(acc.reading, attempt.scores?.readingBand);
    addBandToAccumulator(acc.writing, attempt.scores?.writingBand);
    addBandToAccumulator(acc.overall, attempt.scores?.overallBand);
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
  };
}

export async function getStudentProgress(
  currentUser: { id: string; role: string },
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

  const student = (await UserModel.findById(studentId)
    .select("fullName email role targetBand")
    .lean()) as {
    _id: Types.ObjectId;
    role: string;
    fullName?: string;
    email?: string;
    targetBand?: number;
  } | null;

  if (!student || student.role !== "student") {
    throw new NotFoundError("Học sinh không tồn tại.");
  }

  const rawAttempts = (await AttemptModel.find({
    studentId,
    status: { $in: ["submitted", "expired"] },
  })
    .select(
      "_id examId submittedAt scores examKind scoringMode skills questionCount totalPoints correctCount wrongCount blankCount"
    )
    .populate("examId", "title kind scoringMode sections.skill sections.part curriculum")
    .sort({ submittedAt: -1, _id: -1 })
    .limit(query.limit ?? 100)
    .lean()) as unknown as Array<{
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
