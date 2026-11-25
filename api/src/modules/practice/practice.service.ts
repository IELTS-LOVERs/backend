import mongoose from "mongoose";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { resolveBannerUrl } from "../../common/utils/banner-url.util.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { AttemptModel, type IAttempt } from "../attempts/attempt.model.js";
import { ExamModel, type IExam } from "../exams/exam.model.js";
import { countExamPoints, countExamQuestions } from "../exams/exam.service.js";
import {
  buildCollectionPremiumMap,
  hasExamPostSubmissionResources,
  isExamPremiumForPractice,
} from "./exam-tier.js";
import type { CatalogQuery, HeatmapQuery } from "./practice.validation.js";
import {
  addDays,
  calculatePracticeStreaks,
  deriveDailyPracticeStatus,
  toVnDateKey,
  VN_TIMEZONE,
  vnDayEndUtc,
  vnDayStartUtc,
  type DailyPracticeStatus,
} from "./vn-date.util.js";

export {
  addDays,
  getMondayKey,
  toVnDateKey,
  VN_OFFSET_MS,
  vnDayEndUtc,
  vnDayStartUtc,
  type DailyPracticeStatus,
} from "./vn-date.util.js";
export {
  exportWeeklyReportCsv,
  getClassWeeklyReport,
  type WeeklyReportDayCell,
  type WeeklyReportResponse,
  type WeeklyReportStudentItem,
} from "./weekly-report.js";

export const DEFAULT_PRACTICE_CATALOG_LIMIT = 200;
export const MAX_PRACTICE_CATALOG_LIMIT = 200;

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

  const [exams, total] = await Promise.all([
    ExamModel.find(filter)
      .select(
        "_id title bannerUrl durationMinutes createdAt kind isPremium curriculum postSubmissionResources sections.skill sections.part sections.title sections.transcript sections.questionGroups.groupType sections.questionGroups.config.sampleAnswer sections.questionGroups.questions.points"
      )
      .sort({
        "curriculum.collectionName": 1,
        "curriculum.testNumber": 1,
        "curriculum.orderIndex": 1,
        "curriculum.part": 1,
        title: 1,
      })
      .skip(skip)
      .limit(limit)
      .lean() as Promise<IExam[]>,
    ExamModel.countDocuments(filter),
  ]);
  const pagination: CatalogPagination = {
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
  };

  if (exams.length === 0) {
    return { items: [], pagination };
  }

  const examIds = exams.map((e) => e._id);
  const attempts = (await AttemptModel.find({
    studentId: new mongoose.Types.ObjectId(studentId),
    examId: { $in: examIds },
  })
    .select(
      "examId status scores submittedAt questionCount startedAt updatedAt totalPoints correctCount wrongCount blankCount"
    )
    .lean()) as unknown as IAttempt[];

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
  const requestedStudentId = query.studentId?.trim() || undefined;
  let targetStudentId = currentUser.id;

  if (currentUser.role === "student") {
    if (requestedStudentId && requestedStudentId !== currentUser.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Học sinh chỉ có quyền xem biểu đồ luyện tập của chính mình."
      );
    }
  } else if (currentUser.role === "teacher") {
    if (!requestedStudentId) {
      throw new BadRequestError(
        "STUDENT_ID_REQUIRED",
        "Giáo viên cần truyền studentId để xem biểu đồ luyện tập."
      );
    }
    if (!(await canStaffViewStudent(currentUser, requestedStudentId))) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có quyền xem học sinh thuộc lớp/bài tập do mình phụ trách."
      );
    }
    targetStudentId = requestedStudentId;
  } else if (currentUser.role === "admin" && requestedStudentId) {
    if (!mongoose.isValidObjectId(requestedStudentId)) {
      throw new BadRequestError(
        "INVALID_STUDENT_ID",
        "Mã học sinh không hợp lệ."
      );
    }
    targetStudentId = requestedStudentId;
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

  const attempts = (await AttemptModel.find({
    studentId: new mongoose.Types.ObjectId(targetStudentId),
    status: { $in: ["submitted", "expired"] },
    suspicious: { $ne: true },
    submittedAt: { $gte: startUtc, $lte: endUtc },
  })
    .select("examId examKind submittedAt skills")
    .populate<{
      examId: { kind?: string; type?: string; sections?: Array<{ skill: string }> };
    }>("examId", "kind type sections.skill")
    .lean()) as unknown as Array<{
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

    days.push({
      date: cursor,
      status: deriveDailyPracticeStatus(stats.listening, stats.reading),
      listening: stats.listening,
      reading: stats.reading,
      writing: stats.writing,
    });

    cursor = addDays(cursor, 1);
  }

  // Calculate streaks (Writing-only practice days count toward activity streaks)
  const streak = calculatePracticeStreaks(
    days,
    todayKey,
    (day) => Boolean(day && day.listening + day.reading + day.writing > 0)
  );

  return {
    range: {
      from,
      to,
      timezone: VN_TIMEZONE,
    },
    days,
    streak,
  };
}
