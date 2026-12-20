import mongoose, { type Types } from "mongoose";
import { getTeacherAttemptScope } from "../../common/utils/attempt-access.util.js";
import { buildExamPartLabels } from "../../common/utils/attempt-summary.util.js";
import { AttemptModel, OUTCOME_EXCLUDED_REVIEW_STATUSES } from "../attempts/attempt.model.js";
import { mockBandEligibilityStages } from "../attempts/attempt-band.util.js";
import {
  maskHiddenAttemptFields,
  resolveHiddenAssignmentIdsForStudent,
} from "../attempts/attempt-visibility.util.js";
import { resolveHiddenPlacementAttemptIdsForStudent } from "../placement/placement-result.model.js";
import { getMyAttempts, type MyAttemptItem } from "../attempts/attempt.service.js";
import {
  getMyAssignments,
  type MyAssignment,
} from "../assignments/assignment.service.js";
import { ClassModel } from "../classes/class.model.js";
import { CollectionModel } from "../collections/collection.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { getPendingWritingSubmissions } from "../grading/grading.service.js";
import { MediaModel } from "../media/media.model.js";
import { QuestionModel } from "../questions/question.model.js";
import { UserModel } from "../users/user.model.js";
import { getStudentIntelligence } from "../analytics/student-intelligence.js";
import { getAdminOperations, getTeacherIntelligence, type DashboardClass } from "./dashboard-intelligence.js";

export interface StudentDashboardStats extends Partial<Awaited<ReturnType<typeof getStudentIntelligence>>> {
  assignedCount: number;
  inProgressCount: number;
  submittedCount: number;
  averageBand: number | null;
  recentAttempts: MyAttemptItem[];
  upcomingAssignments: MyAssignment[];
}

export interface TeacherRecentSubmission {
  attemptId: string;
  studentId: string;
  studentName?: string;
  examTitle?: string;
  submittedAt: Date | null;
  overallBand: number | null;
  suspicious: boolean;
  examKind?: "practice" | "mock";
  scoringMode?: "band" | "raw";
  skills?: string[];
  partLabels?: string[];
  rawScore?: number;
  totalPoints?: number;
  correctCount?: number;
  questionCount?: number;
  percentage?: number;
}

export interface TeacherDashboardStats extends Partial<Awaited<ReturnType<typeof getTeacherIntelligence>>> {
  totalClasses: number;
  totalStudents: number;
  pendingGradingCount: number;
  averageScore: number | null;
  recentSubmissions: TeacherRecentSubmission[];
}

export interface MaterialsSummary {
  examsCount: number;
  practicesCount: number;
  questionsCount: number;
  collectionsCount: number;
  mediaCount: number;
}

export interface AdminDashboardStats extends TeacherDashboardStats {
  totalUsers: number;
  pendingUsersCount: number;
  activeUsersCount: number;
  teachersCount: number;
  studentsCount: number;
  suspiciousAttemptsCount: number;
  operationsHealth?: Awaited<ReturnType<typeof getAdminOperations>>;
}

/**
 * Calculates the arithmetic mean of overall band scores, rounded to 1 decimal place.
 * Returns null if no valid scores are provided.
 */
export function calculateAverageBand(
  scores: Array<number | null | undefined>
): number | null {
  const validScores = scores.filter(
    (score): score is number => typeof score === "number" && !Number.isNaN(score)
  );

  if (validScores.length === 0) {
    return null;
  }

  const sum = validScores.reduce((acc, score) => acc + score, 0);
  return Math.round((sum / validScores.length) * 10) / 10;
}

export async function getStudentDashboard(
  studentId: string
): Promise<StudentDashboardStats> {
  const studentObjectId = /^[0-9a-fA-F]{24}$/.test(studentId)
    ? new mongoose.Types.ObjectId(studentId)
    : studentId;
  const hiddenIds = await resolveHiddenAssignmentIdsForStudent(studentId);
  const hiddenAssignmentIds = hiddenIds.map((id) => new mongoose.Types.ObjectId(id));
  const hiddenPlacementIds =
    mongoose.connection.readyState === 1
      ? await resolveHiddenPlacementAttemptIdsForStudent(studentId)
      : new Set<string>();
  const hiddenPlacementObjIds = [...hiddenPlacementIds]
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const [assignments, inProgressCount, submittedCount, scoreAggResult, recentResult, student] =
    await Promise.all([
      getMyAssignments(studentId),
      AttemptModel.countDocuments({ studentId, status: "in_progress" }),
      AttemptModel.countDocuments({ studentId, status: { $in: ["submitted", "expired"] } }),
      AttemptModel.aggregate<{ _id: null; averageBand: number | null }>([
        {
          $match: {
            studentId: studentObjectId,
            assignmentId: { $nin: hiddenAssignmentIds },
            ...(hiddenPlacementObjIds.length > 0
              ? { _id: { $nin: hiddenPlacementObjIds } }
              : {}),
            status: { $in: ["submitted", "expired"] },
            "scores.overallBand": { $ne: null },
            scoringMode: { $ne: "raw" },
            "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
            $or: [{ examKind: "mock" }, { examKind: { $exists: false } }],
          },
        },
        ...mockBandEligibilityStages,
        {
          $group: {
            _id: null,
            averageBand: { $avg: "$scores.overallBand" },
          },
        },
      ]),
      getMyAttempts(studentId, { page: 1, limit: 5, status: "submitted,expired" }),
      UserModel.findById(studentId).select("targetBand examDate").lean(),
    ]);
  const intelligence = await getStudentIntelligence(
    studentId,
    hiddenIds,
    student?.targetBand ?? null,
    student?.examDate,
    { excludeHiddenPlacement: true }
  );

  const assignedCount = assignments.filter(
    (item) => item.submissionStatus === "not_started"
  ).length;

  const rawAvg = scoreAggResult[0]?.averageBand;
  const averageBand =
    typeof rawAvg === "number" && !Number.isNaN(rawAvg)
      ? Math.round(rawAvg * 10) / 10
      : null;

  const upcomingAssignments = assignments
    .filter(
      (item) =>
        item.submissionStatus === "not_started" ||
        item.submissionStatus === "in_progress"
    )
    .filter((item) => !item.deadline || item.deadline.getTime() >= Date.now())
    .sort((a, b) => (a.deadline?.getTime() ?? Infinity) - (b.deadline?.getTime() ?? Infinity))
    .slice(0, 5);

  const recentAttempts =
    hiddenPlacementIds.size > 0
      ? recentResult.items.map((item) =>
          hiddenPlacementIds.has(item.id) ? maskHiddenAttemptFields(item) : item
        )
      : recentResult.items;

  return {
    assignedCount,
    inProgressCount,
    submittedCount,
    averageBand,
    recentAttempts,
    upcomingAssignments,
    ...intelligence,
  };
}

async function getDashboardSubmissionSummary(
  userId: string,
  role: string,
  classId?: string,
  includeTeacherIntelligence = false
): Promise<TeacherDashboardStats> {
  const isAdmin = role === "admin";
  const classFilter = {
    ...(isAdmin ? {} : { teacherId: userId }),
    ...(classId ? { _id: classId, status: { $ne: "archived" as const } } : {}),
  };

  const classesPromise = ClassModel.find(classFilter)
    .select("_id students name code schedule targetBand status createdAt")
    .lean<DashboardClass[]>();

  const [classes, scope, pendingGradingResult] = await Promise.all([
    classesPromise,
    isAdmin ? Promise.resolve(null) : getTeacherAttemptScope(userId),
    getPendingWritingSubmissions(userId, role, { page: 1, limit: 5, ...(classId ? { classId } : {}) }),
  ]);

  const totalClasses = classes.length;

  // Aggregate unique student IDs across managed classes
  const studentIdSet = new Set<string>();
  for (const cls of classes) {
    for (const student of cls.students ?? []) {
      studentIdSet.add(student.toString());
    }
  }
  const totalStudents = studentIdSet.size;
  const pendingGradingCount = pendingGradingResult.totalPending;
  const loadIntelligence = (attemptScope: Record<string, unknown>) => includeTeacherIntelligence
    ? getTeacherIntelligence(classes.filter((cls) => cls.status !== "archived"), isAdmin ? undefined : userId, classId, attemptScope)
    : undefined;

  if ((!isAdmin && scope && scope.scopeOr.length === 0) || (classId && !classes.length)) {
    return {
      totalClasses,
      totalStudents,
      pendingGradingCount,
      averageScore: null,
      recentSubmissions: [],
      ...await loadIntelligence({ _id: { $in: [] } }),
    };
  }

  const avgAndClauses: Array<Record<string, unknown>> = [
    { status: { $in: ["submitted", "expired"] } },
    { "scores.overallBand": { $ne: null } },
    { $or: [{ examKind: "mock" }, { examKind: { $exists: false } }] },
    { scoringMode: { $ne: "raw" } },
    { "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES } },
  ];
  const recentFilter: Record<string, unknown> = {
    status: { $in: ["submitted", "expired"] },
  };

  if (!isAdmin && scope) {
    avgAndClauses.push({ $or: scope.scopeOr });
    recentFilter.$or = scope.scopeOr;
  }
  if (classId) {
    const classStudentIds = classes.flatMap((cls) => cls.students ?? []);
    avgAndClauses.push({ studentId: { $in: classStudentIds } });
    recentFilter.studentId = { $in: classStudentIds };
  }

  const [scoreAggResult, rawRecentSubmissions, intelligence] = await Promise.all([
    AttemptModel.aggregate<{ _id: null; averageBand: number | null }>([
      { $match: { $and: avgAndClauses } },
      ...mockBandEligibilityStages,
      { $group: { _id: null, averageBand: { $avg: "$scores.overallBand" } } },
    ]),
    AttemptModel.find(recentFilter)
      .select(
        "_id studentId examId submittedAt scores suspicious examKind scoringMode skills totalPoints correctCount questionCount"
      )
      .populate("studentId", "fullName email")
      .populate("examId", "title kind scoringMode sections.skill sections.part curriculum")
      .sort({ submittedAt: -1 })
      .limit(5)
      .lean(),
    loadIntelligence(recentFilter),
  ]);

  const rawAvg = scoreAggResult[0]?.averageBand;
  const averageScore =
    typeof rawAvg === "number" && !Number.isNaN(rawAvg)
      ? Math.round(rawAvg * 10) / 10
      : null;

  const recentSubmissions: TeacherRecentSubmission[] = rawRecentSubmissions.map(
    (attempt) => {
      const studentDoc = attempt.studentId as unknown as {
        _id: Types.ObjectId;
        fullName?: string;
        email?: string;
      } | null;
      const examDoc = attempt.examId as unknown as {
        _id: Types.ObjectId;
        title?: string;
        kind?: "practice" | "mock";
        scoringMode?: "band" | "raw";
        sections?: Array<{ skill?: string; part?: number }>;
        curriculum?: { part?: number };
      } | null;

      const typedAttempt = attempt as unknown as {
        _id: Types.ObjectId;
        studentId?: unknown;
        submittedAt?: Date;
        scores?: { listeningRaw?: number; readingRaw?: number; overallBand?: number };
        suspicious: boolean;
        examKind?: "practice" | "mock";
        scoringMode?: "band" | "raw";
        skills?: string[];
        totalPoints?: number;
        correctCount?: number;
        questionCount?: number;
      };

      const examKind = typedAttempt.examKind ?? examDoc?.kind;
      const scoringMode =
        examKind === "practice"
          ? "raw"
          : (typedAttempt.scoringMode ?? examDoc?.scoringMode);
      const rawScore =
        typedAttempt.scores?.listeningRaw !== undefined ||
        typedAttempt.scores?.readingRaw !== undefined
          ? (typedAttempt.scores?.listeningRaw ?? 0) +
            (typedAttempt.scores?.readingRaw ?? 0)
          : undefined;
      const totalPoints = typedAttempt.totalPoints;
      const percentage =
        rawScore !== undefined && totalPoints && totalPoints > 0
          ? Math.round((rawScore / totalPoints) * 100)
          : undefined;
      const partLabels = examDoc?.sections
        ? buildExamPartLabels(examDoc.sections, examDoc.curriculum?.part)
        : undefined;

      return {
        attemptId: typedAttempt._id.toString(),
        studentId: studentDoc?._id
          ? studentDoc._id.toString()
          : typedAttempt.studentId
            ? String(typedAttempt.studentId)
            : "",
        studentName: studentDoc?.fullName ?? studentDoc?.email ?? "Tài khoản đã xoá",
        examTitle: examDoc?.title ?? "Đề thi đã xoá",
        submittedAt: typedAttempt.submittedAt ?? null,
        overallBand:
          scoringMode === "raw"
            ? null
            : (typedAttempt.scores?.overallBand ?? null),
        suspicious: typedAttempt.suspicious,
        ...(examKind ? { examKind } : {}),
        ...(scoringMode ? { scoringMode } : {}),
        ...(typedAttempt.skills && typedAttempt.skills.length > 0
          ? { skills: typedAttempt.skills }
          : {}),
        ...(partLabels && partLabels.length > 0 ? { partLabels } : {}),
        ...(rawScore !== undefined ? { rawScore } : {}),
        ...(totalPoints !== undefined ? { totalPoints } : {}),
        ...(typedAttempt.correctCount !== undefined
          ? { correctCount: typedAttempt.correctCount }
          : {}),
        ...(typedAttempt.questionCount !== undefined
          ? { questionCount: typedAttempt.questionCount }
          : {}),
        ...(percentage !== undefined ? { percentage } : {}),
      };
    }
  );

  return {
    totalClasses,
    totalStudents,
    pendingGradingCount,
    averageScore,
    recentSubmissions,
    ...intelligence,
  };
}

export function getTeacherDashboard(userId: string, role: string, classId?: string) {
  return getDashboardSubmissionSummary(userId, role, classId, true);
}

export async function getMaterialsSummary(
  userId: string,
  role: string
): Promise<MaterialsSummary> {
  const isAdmin = role === "admin";
  const ownerFilter = isAdmin ? {} : { createdBy: userId };
  const mediaFilter = isAdmin
    ? { status: "confirmed" as const }
    : { uploadedBy: userId, status: "confirmed" as const };

  const [examsCount, practicesCount, questionsCount, collectionsCount, mediaCount] =
    await Promise.all([
      ExamModel.countDocuments({
        ...ownerFilter,
        $or: [{ kind: "mock" }, { kind: { $exists: false } }],
      }),
      ExamModel.countDocuments({ ...ownerFilter, kind: "practice" }),
      QuestionModel.countDocuments(ownerFilter),
      CollectionModel.countDocuments(ownerFilter),
      MediaModel.countDocuments(mediaFilter),
    ]);

  return {
    examsCount,
    practicesCount,
    questionsCount,
    collectionsCount,
    mediaCount,
  };
}

export async function getAdminDashboard(userId: string): Promise<AdminDashboardStats> {
  const [
    teacherStats,
    totalUsers,
    pendingUsersCount,
    activeUsersCount,
    teachersCount,
    studentsCount,
    suspiciousAttemptsCount,
    operationsHealth,
  ] = await Promise.all([
    getDashboardSubmissionSummary(userId, "admin"),
    UserModel.countDocuments({}),
    UserModel.countDocuments({ status: "pending" }),
    UserModel.countDocuments({ status: "active" }),
    UserModel.countDocuments({ role: "teacher" }),
    UserModel.countDocuments({ role: "student" }),
    AttemptModel.countDocuments({ suspicious: true }),
    getAdminOperations(),
  ]);

  return {
    ...teacherStats,
    totalUsers,
    pendingUsersCount,
    activeUsersCount,
    teachersCount,
    studentsCount,
    suspiciousAttemptsCount,
    operationsHealth,
  };
}
