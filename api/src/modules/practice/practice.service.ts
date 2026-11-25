import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import mongoose, { type Types } from "mongoose";
import { env } from "../../config/env.js";
import { mediaKeyFromUrl } from "../../config/minio.js";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { csvEscape } from "../../common/utils/csv.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel, type IExam } from "../exams/exam.model.js";
import { countExamQuestions, countExamPoints, normalizeBannerUrl } from "../exams/exam.service.js";
import { resolveMediaKeyUrl } from "../media/media.service.js";
import {
  buildCollectionPremiumMap,
  hasExamPostSubmissionResources,
  isExamPremiumForPractice,
} from "./exam-tier.js";
import type { CatalogQuery, HeatmapQuery } from "./practice.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
export const DEFAULT_PRACTICE_CATALOG_LIMIT = 200;
export const MAX_PRACTICE_CATALOG_LIMIT = 200;

async function resolveBannerUrl(url: string | null | undefined): Promise<string | undefined> {
  if (!url) return undefined;
  if (env.MINIO_BUCKET_POLICY === "private") {
    const key = mediaKeyFromUrl(url);
    if (key) {
      return await resolveMediaKeyUrl(key);
    }
  }
  return normalizeBannerUrl(url) ?? undefined;
}

export const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Escape user input before passing it to `new RegExp` (prevents 500/ReDoS). */

export function toVnDateKey(date: Date): string {
  return new Date(date.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

export function vnDayStartUtc(dayKey: string): Date {
  return new Date(`${dayKey}T00:00:00+07:00`);
}

export function vnDayEndUtc(dayKey: string): Date {
  return new Date(`${dayKey}T23:59:59.999+07:00`);
}

/**
 * Returns Monday (YYYY-MM-DD) for any given local date string.
 */
export function getMondayKey(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const day = date.getUTCDay(); // 0 is Sunday, 1 is Monday...
  const diff = day === 0 ? -6 : 1 - day;
  date.setUTCDate(date.getUTCDate() + diff);
  return date.toISOString().slice(0, 10);
}

export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return date.toISOString().slice(0, 10);
}

export type DailyPracticeStatus = "both" | "listening_only" | "reading_only" | "none";

/** Practice counters per skill. Writing is tracked separately (teacher-graded). */
export interface SkillPracticeCounts {
  listening: number;
  reading: number;
  writing: number;
}

export interface CatalogItemProgress {
  status: "not_started" | "in_progress" | "completed";
  attemptId?: string;
  lastSubmittedAt?: Date;
  rawScore?: number;
  totalPoints?: number;
  percentage?: number;
  correctCount?: number;
  wrongCount?: number;
  blankCount?: number;
}

export interface CatalogItem {
  examId: string;
  title: string;
  bannerUrl?: string;
  durationMinutes: number;
  /** Ngày tạo/đăng bài — additive, dùng để sắp xếp ở trang học sinh. */
  createdAt?: Date;
  questionCount: number;
  totalPoints: number;
  kind: "practice";
  isPremium?: boolean;
  hasPostSubmissionResources?: boolean;
  curriculum?: {
    collectionName?: string;
    testNumber?: number;
    part?: number;
    orderIndex?: number;
  };
  skills: string[];
  parts: number[];
  sections: Array<{
    skill: string;
    part: number;
    title?: string;
  }>;
  questionTypes?: string[];
  progress: CatalogItemProgress;
}

export interface CatalogPagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface CatalogResponse {
  items: CatalogItem[];
  pagination?: CatalogPagination;
}

export interface HeatmapDay {
  date: string;
  status: DailyPracticeStatus;
  listening: number;
  reading: number;
  /** Writing practice attempts on that day (teacher-graded). */
  writing: number;
}

export interface HeatmapResponse {
  range: {
    from: string;
    to: string;
    timezone: string;
  };
  days: HeatmapDay[];
  streak: {
    current: number;
    longest: number;
  };
}

export interface WeeklyReportDayCell {
  date: string;
  status: DailyPracticeStatus;
  listening: number;
  reading: number;
  /** Writing practice attempts on that day (teacher-graded). */
  writing: number;
  practiceCount: number;
  mockCount: number;
}

export interface WeeklyReportStudentItem {
  student: {
    id: string;
    fullName: string;
  };
  days: WeeklyReportDayCell[];
  assignmentsDue: number;
  assignmentsCompleted: number;
  completionRate: number | null;
  practiceAttempts: number;
  practiceAccuracy: number | null;
  mockAverageBand: number | null;
}

export interface WeeklyReportResponse {
  class: {
    id: string;
    name: string;
    code: string;
  };
  week: {
    from: string;
    to: string;
    timezone: string;
  };
  students: WeeklyReportStudentItem[];
  totals: {
    students: number;
    assignmentsDue: number;
    assignmentsCompleted: number;
    completionRate: number | null;
  };
}

/**
 * Student Practice Catalog with individual progress
 */
export async function getPracticeCatalog(
  studentId: string,
  query: CatalogQuery
): Promise<CatalogResponse> {
  const filter: Record<string, unknown> = {
    $or: [{ kind: "practice" }, { type: "practice" }],
    status: "published",
  };

  if (query.collectionName) {
    filter["curriculum.collectionName"] = new RegExp(
      escapeRegExp(query.collectionName.trim()),
      "i"
    );
  }

  if (query.skill) {
    filter["sections.skill"] = query.skill;
  }

  if (query.part !== undefined) {
    filter.$and = [
      {
        $or: [
          { "curriculum.part": query.part },
          { "sections.part": query.part },
        ],
      },
    ];
  }

  if (query.search) {
    filter.title = new RegExp(escapeRegExp(query.search.trim()), "i");
  }

  const page = Math.max(1, query.page ?? 1);
  const limit = Math.min(
    Math.max(1, query.limit ?? DEFAULT_PRACTICE_CATALOG_LIMIT),
    MAX_PRACTICE_CATALOG_LIMIT
  );
  const skip = (page - 1) * limit;

  let examsQuery = ExamModel.find(filter);
  if (typeof (examsQuery as { select?: unknown }).select === "function") {
    examsQuery = (examsQuery as { select: (p: string) => typeof examsQuery }).select(
      "_id title bannerUrl durationMinutes createdAt kind isPremium curriculum postSubmissionResources sections.skill sections.part sections.title sections.transcript sections.questionGroups.groupType sections.questionGroups.config.sampleAnswer sections.questionGroups.questions.points"
    );
  }
  const sortedQuery = examsQuery.sort({
    "curriculum.collectionName": 1,
    "curriculum.testNumber": 1,
    "curriculum.orderIndex": 1,
    "curriculum.part": 1,
    title: 1,
  });
  const hasPaginationChain =
    typeof (sortedQuery as { skip?: unknown }).skip === "function" &&
    typeof (sortedQuery as { limit?: unknown }).limit === "function";

  let chainedExams: unknown = sortedQuery;
  if (hasPaginationChain) {
    chainedExams = (
      chainedExams as { skip: (n: number) => { limit: (n: number) => unknown } }
    )
      .skip(skip)
      .limit(limit);
  }
  if (typeof (chainedExams as { lean?: unknown }).lean === "function") {
    chainedExams = (chainedExams as { lean: () => unknown }).lean();
  }
  const [exams, total] = await Promise.all([
    chainedExams as Promise<IExam[]>,
    hasPaginationChain ? ExamModel.countDocuments(filter) : Promise.resolve(-1),
  ]);
  const resolvedTotal = total >= 0 ? total : exams.length;
  const pagination: CatalogPagination = {
    total: resolvedTotal,
    page,
    limit,
    totalPages: Math.ceil(resolvedTotal / limit) || 1,
  };

  if (exams.length === 0) {
    return { items: [], pagination };
  }

  const examIds = exams.map((e) => e._id);
  let attQuery = AttemptModel.find({
    studentId: new mongoose.Types.ObjectId(studentId),
    examId: { $in: examIds },
  });
  if (typeof (attQuery as { select?: unknown }).select === "function") {
    attQuery = (attQuery as { select: (p: string) => typeof attQuery }).select(
      "examId status scores submittedAt questionCount startedAt updatedAt totalPoints correctCount wrongCount blankCount"
    );
  }
  if (typeof (attQuery as { lean?: unknown }).lean === "function") {
    attQuery = (attQuery as { lean: () => typeof attQuery }).lean();
  }
  const attempts = (await attQuery) as unknown as IAttempt[];

  const attemptsByExam = new Map<string, typeof attempts>();

  for (const attempt of attempts) {
    const k = attempt.examId.toString();
    const list = attemptsByExam.get(k) ?? [];
    list.push(attempt);
    attemptsByExam.set(k, list);
  }

  const collectionNames = exams
    .map((e) => e.curriculum?.collectionName ?? "")
    .filter((name) => name.trim().length > 0);
  const collectionPremiumMap = await buildCollectionPremiumMap(collectionNames);

  const items: CatalogItem[] = await Promise.all(
    exams.map(async (exam) => {
      const totalQCount = countExamQuestions(exam);
      const totalPoints = countExamPoints(exam);
      const examAttempts = attemptsByExam.get(exam._id.toString()) ?? [];

      const inProgress = examAttempts.find((a) => a.status === "in_progress");
      let progress: CatalogItemProgress;

      if (inProgress) {
        progress = {
          status: "in_progress",
          attemptId: inProgress._id.toString(),
        };
      } else {
        const submittedAttempts = examAttempts.filter(
          (a) => a.status === "submitted" || a.status === "expired"
        );
        if (submittedAttempts.length > 0) {
          submittedAttempts.sort((a, b) => {
            const refA = a.submittedAt ?? a.updatedAt ?? a.startedAt;
            const refB = b.submittedAt ?? b.updatedAt ?? b.startedAt;
            const tA = refA ? new Date(refA).getTime() : 0;
            const tB = refB ? new Date(refB).getTime() : 0;
            return tB - tA;
          });

          const latest = submittedAttempts[0];
          const rawScore = (latest.scores?.listeningRaw ?? 0) + (latest.scores?.readingRaw ?? 0);
          const attemptPoints = totalPoints === 0 ? 0 : latest.totalPoints || totalPoints;
          const percentage = attemptPoints > 0 ? Math.round((rawScore / attemptPoints) * 100) : 0;

          progress = {
            status: "completed",
            attemptId: latest._id.toString(),
            lastSubmittedAt: latest.submittedAt,
            rawScore,
            totalPoints: attemptPoints,
            percentage,
            correctCount: latest.correctCount,
            wrongCount: latest.wrongCount,
            blankCount: latest.blankCount,
          };
        } else {
          progress = {
            status: "not_started",
          };
        }
      }

      const skills = Array.from(new Set(exam.sections.map((s) => s.skill)));
      const parts = Array.from(new Set(exam.sections.map((s) => s.part))).sort((a, b) => a - b);
      const sections = exam.sections.map((s) => ({
        skill: s.skill,
        part: s.part,
        title: s.title,
      }));

      const questionTypes: string[] = [];
      for (const section of exam.sections) {
        for (const group of section.questionGroups || []) {
          if (group.groupType && !questionTypes.includes(group.groupType)) {
            questionTypes.push(group.groupType);
          }
        }
      }

      return {
        examId: exam._id.toString(),
        title: exam.title,
        bannerUrl: await resolveBannerUrl(exam.bannerUrl),
        durationMinutes: exam.durationMinutes,
        createdAt: exam.createdAt,
        questionCount: totalQCount,
        totalPoints,
        kind: "practice",
        isPremium: isExamPremiumForPractice(exam, collectionPremiumMap),
        hasPostSubmissionResources: hasExamPostSubmissionResources(exam),
        curriculum: exam.curriculum
          ? {
              collectionName: exam.curriculum.collectionName,
              testNumber: exam.curriculum.testNumber,
              part: exam.curriculum.part,
              orderIndex: exam.curriculum.orderIndex,
            }
          : undefined,
        skills,
        parts,
        sections,
        questionTypes,
        progress,
      };
    })
  );

  return { items, pagination };
}

/**
 * Practice heatmap for student (Asia/Ho_Chi_Minh UTC+7)
 */
export async function getPracticeHeatmap(
  currentUser: { id: string; role: string },
  query: HeatmapQuery
): Promise<HeatmapResponse> {
  let targetStudentId = currentUser.id;

  if (currentUser.role === "student") {
    if (query.studentId && query.studentId !== currentUser.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Học sinh chỉ có quyền xem biểu đồ luyện tập của chính mình."
      );
    }
  } else if (currentUser.role === "teacher") {
    if (!query.studentId) {
      throw new BadRequestError(
        "STUDENT_ID_REQUIRED",
        "Giáo viên cần truyền studentId để xem biểu đồ luyện tập."
      );
    }
    if (!(await canStaffViewStudent(currentUser, query.studentId))) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có quyền xem học sinh thuộc lớp/bài tập do mình phụ trách."
      );
    }
    targetStudentId = query.studentId;
  } else if (currentUser.role === "admin" && query.studentId) {
    if (!mongoose.isValidObjectId(query.studentId)) {
      throw new BadRequestError(
        "INVALID_STUDENT_ID",
        "Mã học sinh không hợp lệ."
      );
    }
    targetStudentId = query.studentId;
  }

  const todayKey = toVnDateKey(new Date());
  let to = query.to ?? query.endDate ?? todayKey;
  let from = query.from ?? query.startDate ?? addDays(to, -180);

  if (from > to) {
    const temp = from;
    from = to;
    to = temp;
  }

  // Cap at 366 days
  const startDt = new Date(from);
  const endDt = new Date(to);
  const diffDays = Math.round((endDt.getTime() - startDt.getTime()) / (24 * 60 * 60 * 1000));
  if (diffDays > 366) {
    from = addDays(to, -365);
  }

  const startUtc = vnDayStartUtc(from);
  const endUtc = vnDayEndUtc(to);

  let attemptsFind = AttemptModel.find({
    studentId: new mongoose.Types.ObjectId(targetStudentId),
    status: { $in: ["submitted", "expired"] },
    suspicious: { $ne: true },
    submittedAt: { $gte: startUtc, $lte: endUtc },
  });
  if (typeof (attemptsFind as { select?: unknown }).select === "function") {
    attemptsFind = (attemptsFind as { select: (p: string) => typeof attemptsFind }).select(
      "examId examKind submittedAt skills"
    );
  }
  let chainedAttempts = attemptsFind.populate<{ examId: { kind?: string; type?: string; sections?: Array<{ skill: string }> } }>(
    "examId",
    "kind type sections.skill"
  );
  if (typeof (chainedAttempts as { lean?: unknown }).lean === "function") {
    chainedAttempts = (chainedAttempts as { lean: () => typeof chainedAttempts }).lean();
  }
  const attempts = (await chainedAttempts) as unknown as Array<{
    examId?: { kind?: string; type?: string; sections?: Array<{ skill: string }> };
    examKind?: string;
    submittedAt?: Date;
    skills?: string[];
  }>;


  // Group practice attempts by VN date
  const dayStatsMap = new Map<string, SkillPracticeCounts>();

  for (const attempt of attempts) {
    const exam = attempt.examId;
    const kind = attempt.examKind ?? exam?.kind ?? exam?.type ?? "mock";
    if (kind !== "practice") continue; // Exclude mocks!

    const ts = attempt.submittedAt;
    if (!ts) continue;

    const dateKey = toVnDateKey(ts);

    let stats = dayStatsMap.get(dateKey);
    if (!stats) {
      stats = { listening: 0, reading: 0, writing: 0 };
      dayStatsMap.set(dateKey, stats);
    }

    const skills = attempt.skills && attempt.skills.length > 0
      ? attempt.skills
      : (exam?.sections ?? []).map((s) => s.skill);

    if (skills.includes("listening")) stats.listening += 1;
    if (skills.includes("reading")) stats.reading += 1;
    // Writing has no auto score, but the practice activity still counts.
    if (skills.includes("writing")) stats.writing += 1;
  }

  // Build full days list
  const days: HeatmapDay[] = [];
  let cursor = from;

  while (cursor <= to) {
    const stats = dayStatsMap.get(cursor) ?? { listening: 0, reading: 0, writing: 0 };
    let status: DailyPracticeStatus = "none";
    if (stats.listening > 0 && stats.reading > 0) {
      status = "both";
    } else if (stats.listening > 0) {
      status = "listening_only";
    } else if (stats.reading > 0) {
      status = "reading_only";
    }

    days.push({
      date: cursor,
      status,
      listening: stats.listening,
      reading: stats.reading,
      writing: stats.writing,
    });

    cursor = addDays(cursor, 1);
  }

  // Calculate streaks (Writing-only practice days count toward activity streaks)
  const isHeatmapDayActive = (day: HeatmapDay | undefined): boolean =>
    Boolean(day && day.listening + day.reading + day.writing > 0);

  const dayMap = new Map<string, HeatmapDay>(days.map((d) => [d.date, d]));
  const yesterdayKey = addDays(todayKey, -1);

  let currentStreak = 0;
  let streakCursor: string | null = null;

  if (isHeatmapDayActive(dayMap.get(todayKey))) {
    streakCursor = todayKey;
  } else if (isHeatmapDayActive(dayMap.get(yesterdayKey))) {
    streakCursor = yesterdayKey;
  }

  if (streakCursor) {
    while (streakCursor) {
      const d = dayMap.get(streakCursor);
      if (isHeatmapDayActive(d)) {
        currentStreak += 1;
        streakCursor = addDays(streakCursor, -1);
      } else {
        break;
      }
    }
  }

  // Longest streak in range
  let longestStreak = 0;
  let tempStreak = 0;
  for (const day of days) {
    if (isHeatmapDayActive(day)) {
      tempStreak += 1;
      if (tempStreak > longestStreak) longestStreak = tempStreak;
    } else {
      tempStreak = 0;
    }
  }

  return {
    range: {
      from,
      to,
      timezone: "Asia/Ho_Chi_Minh",
    },
    days,
    streak: {
      current: currentStreak,
      longest: longestStreak,
    },
  };
}

function isObjectivePracticeAttempt(attempt: {
  skills?: string[];
  totalPoints?: number;
  questionCount?: number;
  examId?: { sections?: Array<{ skill: string }> };
}): boolean {
  const skills =
    attempt.skills && attempt.skills.length > 0
      ? attempt.skills
      : (attempt.examId?.sections ?? []).map((s) => s.skill);
  if (skills.length > 0) {
    return skills.some((s) => s === "listening" || s === "reading");
  }
  return (attempt.totalPoints ?? 0) > 0 || (attempt.questionCount ?? 0) > 0;
}

/**
 * Class weekly report with CSV export
 */
export async function getClassWeeklyReport(
  currentUser: { id: string; role: string },
  classId: string,
  weekStartQuery?: string,
  studentIdFilter?: string
): Promise<WeeklyReportResponse> {
  if (!OBJECT_ID_REGEX.test(classId)) {
    throw new BadRequestError("INVALID_CLASS_ID", "Mã lớp học không hợp lệ.");
  }

  let clsFind: unknown = ClassModel.findById(classId);
  if (clsFind && typeof (clsFind as { select?: unknown }).select === "function") {
    clsFind = (clsFind as { select: (p: string) => unknown }).select(
      "name code teacherId students"
    );
  }
  const clsPopulated = (clsFind as {
    populate: (
      path: string,
      select: string
    ) => { lean: () => Promise<{
      _id: Types.ObjectId;
      name: string;
      code?: string;
      teacherId: Types.ObjectId;
      students?: Array<{ _id: Types.ObjectId; fullName: string; email: string }>;
    } | null> };
  })
    .populate("students", "fullName email");
  const cls =
    typeof (clsPopulated as { lean?: unknown }).lean === "function"
      ? await clsPopulated.lean()
      : await (clsPopulated as unknown as Promise<{
          _id: Types.ObjectId;
          name: string;
          code?: string;
          teacherId: Types.ObjectId;
          students?: Array<{ _id: Types.ObjectId; fullName: string; email: string }>;
        } | null>);

  if (!cls) {
    throw new NotFoundError("Lớp học không tồn tại.");
  }

  if (currentUser.role !== "admin" && cls.teacherId.toString() !== currentUser.id) {
    throw new ForbiddenError("FORBIDDEN", "Không có quyền xem báo cáo của lớp học này.");
  }

  const todayKey = toVnDateKey(new Date());
  const mondayKey = getMondayKey(weekStartQuery ?? todayKey);
  const sundayKey = addDays(mondayKey, 6);

  const startUtc = vnDayStartUtc(mondayKey);
  const endUtc = vnDayEndUtc(sundayKey);

  const studentList = studentIdFilter
    ? (cls.students ?? []).filter((s) => s._id.toString() === studentIdFilter)
    : (cls.students ?? []);
  const studentIds = studentList.map((s) => s._id);

  // 1. Get assignments due in this week (class-wide + individual).
  const dueDateConditions = [
    { deadline: { $gte: startUtc, $lte: endUtc } },
    { deadline: { $exists: false }, assignedAt: { $gte: startUtc, $lte: endUtc } },
    { deadline: null, assignedAt: { $gte: startUtc, $lte: endUtc } },
  ];
  const assignments = await AssignmentModel.find({
    status: { $ne: "archived" },
    $or: [
      { classId: cls._id, $or: dueDateConditions },
      { studentId: { $in: studentIds }, $or: dueDateConditions },
    ],
  })
    .select("_id examId deadline assignedAt classId studentId")
    .lean();

  const assignmentIds = assignments.map((a) => a._id);

  // 2. Fetch attempts in week or for due assignments
  const attempts = studentIds.length > 0
    ? await AttemptModel.find({
        studentId: { $in: studentIds },
        status: { $in: ["submitted", "expired"] },
        $or: [
          { submittedAt: { $gte: startUtc, $lte: endUtc } },
          { assignmentId: { $in: assignmentIds } },
        ],
      })
        .select("_id studentId status assignmentId submittedAt examKind examId skills scores totalPoints questionCount")
        .populate<{ examId: { kind?: string; type?: string; sections?: Array<{ skill: string }> } }>(
          "examId",
          "kind type sections.skill"
        )
        .lean()
    : [];

  const attemptsByStudent = new Map<string, typeof attempts>();
  for (const attempt of attempts) {
    const sId = attempt.studentId.toString();
    const list = attemptsByStudent.get(sId) ?? [];
    list.push(attempt);
    attemptsByStudent.set(sId, list);
  }

  const weekDayKeys: string[] = [];
  for (let i = 0; i < 7; i++) {
    weekDayKeys.push(addDays(mondayKey, i));
  }

  let totalDueAll = 0;
  let totalCompletedAll = 0;

  const studentsReport: WeeklyReportStudentItem[] = studentList.map((st) => {
    const sId = st._id.toString();
    const studentAttempts = attemptsByStudent.get(sId) ?? [];

    // Assignments due & completed for this student
    const studentAssignments = assignments.filter((assign) => {
      const classMatches =
        !assign.classId || assign.classId.toString() === cls._id.toString();
      const studentMatches =
        !assign.studentId || assign.studentId.toString() === sId;
      return classMatches && studentMatches;
    });
    const assignmentsDueCount = studentAssignments.length;
    let assignmentsCompletedCount = 0;

    for (const assign of studentAssignments) {
      const hasSubmitted = studentAttempts.some(
        (a) =>
          a.assignmentId?.toString() === assign._id.toString() &&
          (a.status === "submitted" || a.status === "expired")
      );
      if (hasSubmitted) assignmentsCompletedCount += 1;
    }

    totalDueAll += assignmentsDueCount;
    totalCompletedAll += assignmentsCompletedCount;

    const completionRate = assignmentsDueCount > 0
      ? Math.round((assignmentsCompletedCount / assignmentsDueCount) * 100) / 100
      : null;

    // Practice attempts submitted in week
    const weekPracticeAttempts = studentAttempts.filter((a) => {
      const ts = a.submittedAt;
      if (!ts || ts < startUtc || ts > endUtc) return false;
      const kind = a.examKind ?? a.examId?.kind ?? a.examId?.type ?? "mock";
      return kind === "practice";
    });

    // Mock attempts submitted in week
    const weekMockAttempts = studentAttempts.filter((a) => {
      const ts = a.submittedAt;
      if (!ts || ts < startUtc || ts > endUtc) return false;
      const kind = a.examKind ?? a.examId?.kind ?? a.examId?.type ?? "mock";
      return kind === "mock";
    });

    const objectivePracticeAttempts = weekPracticeAttempts.filter(
      isObjectivePracticeAttempt
    );
    let practiceAccuracy: number | null = null;
    if (objectivePracticeAttempts.length > 0) {
      let totalRaw = 0;
      let totalMax = 0;
      for (const p of objectivePracticeAttempts) {
        const maxPts = p.totalPoints || p.questionCount || 0;
        if (maxPts <= 0) continue;
        totalRaw += (p.scores?.listeningRaw ?? 0) + (p.scores?.readingRaw ?? 0);
        totalMax += maxPts;
      }
      if (totalMax > 0) {
        practiceAccuracy = Math.round((totalRaw / totalMax) * 100);
      }
    }

    let mockAverageBand: number | null = null;
    const mockBands = weekMockAttempts
      .map((m) => m.scores?.overallBand)
      .filter((b): b is number => typeof b === "number");
    if (mockBands.length > 0) {
      mockAverageBand = Math.round((mockBands.reduce((a, b) => a + b, 0) / mockBands.length) * 10) / 10;
    }

    // Daily cells
    const days: WeeklyReportDayCell[] = weekDayKeys.map((dayKey) => {
      const dayPractice = weekPracticeAttempts.filter((a) => a.submittedAt && toVnDateKey(a.submittedAt) === dayKey);
      const dayMock = weekMockAttempts.filter((a) => a.submittedAt && toVnDateKey(a.submittedAt) === dayKey);

      let listening = 0;
      let reading = 0;
      let writing = 0;

      for (const p of dayPractice) {
        const skills = p.skills && p.skills.length > 0
          ? p.skills
          : (p.examId?.sections ?? []).map((s) => s.skill);
        if (skills.includes("listening")) listening += 1;
        if (skills.includes("reading")) reading += 1;
        if (skills.includes("writing")) writing += 1;
      }

      let status: DailyPracticeStatus = "none";
      if (listening > 0 && reading > 0) status = "both";
      else if (listening > 0) status = "listening_only";
      else if (reading > 0) status = "reading_only";

      return {
        date: dayKey,
        status,
        listening,
        reading,
        writing,
        practiceCount: dayPractice.length,
        mockCount: dayMock.length,
      };
    });

    return {
      student: {
        id: sId,
        fullName: st.fullName,
      },
      days,
      assignmentsDue: assignmentsDueCount,
      assignmentsCompleted: assignmentsCompletedCount,
      completionRate,
      practiceAttempts: weekPracticeAttempts.length,
      practiceAccuracy,
      mockAverageBand,
    };
  });

  const totalsCompletionRate = totalDueAll > 0
    ? Math.round((totalCompletedAll / totalDueAll) * 100) / 100
    : null;

  return {
    class: {
      id: cls._id.toString(),
      name: cls.name,
      code: cls.code ?? "",
    },
    week: {
      from: mondayKey,
      to: sundayKey,
      timezone: "Asia/Ho_Chi_Minh",
    },
    students: studentsReport,
    totals: {
      students: studentList.length,
      assignmentsDue: totalDueAll,
      assignmentsCompleted: totalCompletedAll,
      completionRate: totalsCompletionRate,
    },
  };
}

export function exportWeeklyReportCsv(report: WeeklyReportResponse): string {
  const header = [
    "Học sinh",
    "Thứ 2",
    "Thứ 3",
    "Thứ 4",
    "Thứ 5",
    "Thứ 6",
    "Thứ 7",
    "Chủ nhật",
    "Bài tập đến hạn",
    "Bài tập đã nộp",
    "Tỷ lệ hoàn thành",
    "Bài luyện tập",
    "Độ chính xác luyện tập",
    "Điểm TB đề thi",
  ];

  const lines = [header.map(csvEscape).join(",")];

  for (const s of report.students) {
    const dayCells = s.days.map((d) => {
      const objectiveParts = [
        d.listening > 0 ? `L${d.listening}` : null,
        d.reading > 0 ? `R${d.reading}` : null,
      ].filter(Boolean);
      if (objectiveParts.length > 0) return objectiveParts.join("/");
      if (d.writing > 0) return `W${d.writing}`;
      return "";
    });

    const completionRateText = s.completionRate !== null
      ? `${Math.round(s.completionRate * 100)}%`
      : "—";

    const accuracyText = s.practiceAccuracy !== null
      ? `${s.practiceAccuracy}%`
      : "—";

    const bandText = s.mockAverageBand !== null
      ? String(s.mockAverageBand)
      : "—";

    lines.push(
      [
        csvEscape(s.student.fullName),
        ...dayCells.map(csvEscape),
        csvEscape(s.assignmentsDue),
        csvEscape(s.assignmentsCompleted),
        csvEscape(completionRateText),
        csvEscape(s.practiceAttempts),
        csvEscape(accuracyText),
        csvEscape(bandText),
      ].join(",")
    );
  }

  return lines.join("\n");
}
