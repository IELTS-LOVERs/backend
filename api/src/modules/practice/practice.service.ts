import mongoose, { type Types } from "mongoose";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { resolveBannerUrl } from "../../common/utils/banner-url.util.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { AttemptModel, OUTCOME_EXCLUDED_REVIEW_STATUSES, type IAttempt } from "../attempts/attempt.model.js";
import { resolveHiddenAssignmentIdSetFromAttempts } from "../attempts/attempt-visibility.util.js";
import { ExamModel, type IExam } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import {
  countExamPoints,
  countExamQuestions,
  normalizeTopicTag,
} from "../exams/exam.service.js";
import type { TeacherMode } from "../users/user.model.js";
import {
  buildCollectionPremiumMap,
  hasExamPostSubmissionResources,
  isExamPremiumForPractice,
} from "./exam-tier.js";
import type { CatalogQuery, HeatmapQuery, TopicsQuery } from "./practice.validation.js";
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

/** Practice counters per skill. Writing and speaking are tracked separately (not auto-scored). */
export interface SkillPracticeCounts {
  listening: number;
  reading: number;
  writing: number;
  speaking: number;
}

export interface CatalogItemProgress {
  showScore?: boolean;
  bestPercentage?: number;
  bestRawScore?: number;
  attemptsCount?: number;
  writingReviewStatus?: "pending" | "graded";
  latestWritingBand?: number;
  bestWritingBand?: number;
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
  difficulty?: IExam["difficulty"];
  targetBandRange?: IExam["targetBandRange"];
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
  totalAttempts: number;
  topicTags: string[];
  previewQuestions?: string[];
  progress: CatalogItemProgress;
}

export interface PracticeTopicItem {
  tag: string;
  count: number;
}

export interface PracticeTopicsResponse {
  items: PracticeTopicItem[];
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
  /** Speaking practice attempts on that day. */
  speaking: number;
  attemptsCount: number;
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

const WRITING_SUBTYPE_SET = new Set([
  "dynamic",
  "static",
  "maps",
  "process",
  "opinion",
  "discussion",
  "two_part_questions",
  "rare",
]);

const DEFAULT_CATALOG_SORT: Record<string, 1 | -1> = {
  "curriculum.collectionName": 1,
  "curriculum.testNumber": 1,
  "curriculum.orderIndex": 1,
  "curriculum.part": 1,
  title: 1,
};

const CATALOG_SORTS: Record<NonNullable<CatalogQuery["sort"]>, Record<string, 1 | -1>> = {
  curriculum: DEFAULT_CATALOG_SORT,
  group: DEFAULT_CATALOG_SORT,
  date_desc: { createdAt: -1 },
  date_asc: { createdAt: 1 },
  title_asc: { title: 1, createdAt: -1 },
  title_desc: { title: -1, createdAt: -1 },
  newest: { createdAt: -1 },
  popular: { "stats.submittedAttemptCount": -1, createdAt: -1 },
};

function normalizeQuestionTypesInput(raw: CatalogQuery["questionTypes"] | string | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((item) => item.trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function buildSpeakingPreviewQuestions(sections: IExam["sections"] | undefined): string[] {
  const previews: string[] = [];
  for (const section of sections ?? []) {
    if ((section.skill as string) !== "speaking") continue;
    for (const group of section.questionGroups ?? []) {
      for (const question of group.questions ?? []) {
        const text = typeof question.prompt === "string"
          ? question.prompt.trim().replace(/\s+/g, " ")
          : "";
        if (text) {
          previews.push(text.slice(0, 160));
          if (previews.length >= 3) return previews;
        }
      }
      const cueCard = (group.config as { cueCard?: unknown } | undefined)?.cueCard;
      if (typeof cueCard === "string") {
        const cleanCue = cueCard.trim().replace(/\s+/g, " ");
        if (cleanCue) {
          previews.push(cleanCue.slice(0, 160));
          if (previews.length >= 3) return previews;
        }
      }
    }
  }
  return previews;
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
    purpose: { $ne: "placement" },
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

  const andClauses: Record<string, unknown>[] = [];
  const multiQuestionTypes = normalizeQuestionTypesInput(query.questionTypes);

  if (query.writingTaskType) {
    filter["sections.questionGroups.config.writingTaskType"] = query.writingTaskType;
  } else if (multiQuestionTypes.length > 0) {
    andClauses.push({
      $or: multiQuestionTypes.map((token) =>
        WRITING_SUBTYPE_SET.has(token)
          ? { "sections.questionGroups.config.writingTaskType": token }
          : { "sections.questionGroups.groupType": token }
      ),
    });
  } else if (query.questionType) {
    if (WRITING_SUBTYPE_SET.has(query.questionType)) {
      filter["sections.questionGroups.config.writingTaskType"] = query.questionType;
    } else {
      filter["sections.questionGroups.groupType"] = query.questionType;
    }
  }

  if (query.topic?.trim()) {
    filter.topicTags = normalizeTopicTag(query.topic);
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

  if (query.part !== undefined && query.part !== -1) {
    andClauses.push({
      $or: [
        { "curriculum.part": query.part },
        { "sections.part": query.part },
      ],
    });
  } else if (query.skill === "speaking" && query.part === -1) {
    // "Full đề" Speaking: require >= 2 distinct speaking parts (e.g., 1+2, 1+3, 2+3, or 1+2+3)
    andClauses.push({
      $or: [
        {
          $and: [
            { sections: { $elemMatch: { skill: "speaking", part: 1 } } },
            { sections: { $elemMatch: { skill: "speaking", part: 2 } } },
          ],
        },
        {
          $and: [
            { sections: { $elemMatch: { skill: "speaking", part: 1 } } },
            { sections: { $elemMatch: { skill: "speaking", part: 3 } } },
          ],
        },
        {
          $and: [
            { sections: { $elemMatch: { skill: "speaking", part: 2 } } },
            { sections: { $elemMatch: { skill: "speaking", part: 3 } } },
          ],
        },
      ],
    });
  }

  if (query.status !== undefined) {
    const studentAttempts = (await AttemptModel.find({
      studentId: new mongoose.Types.ObjectId(studentId),
    })
      .select("examId status")
      .lean()) as unknown as Array<{ examId: Types.ObjectId; status: string }>;

    const inProgressSet = new Set<string>();
    const submittedSet = new Set<string>();

    for (const att of studentAttempts) {
      const eid = att.examId.toString();
      if (att.status === "in_progress") {
        inProgressSet.add(eid);
      } else if (att.status === "submitted" || att.status === "expired") {
        submittedSet.add(eid);
      }
    }

    const inProgressIds = [...inProgressSet].map(
      (id) => new mongoose.Types.ObjectId(id)
    );
    const completedIds = [...submittedSet]
      .filter((id) => !inProgressSet.has(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const touchedIds = [...new Set([...inProgressSet, ...submittedSet])].map(
      (id) => new mongoose.Types.ObjectId(id)
    );

    if (query.status === "in_progress") {
      if (inProgressIds.length === 0) {
        return {
          items: [],
          pagination: { total: 0, page, limit, totalPages: 1 },
        };
      }
      andClauses.push({ _id: { $in: inProgressIds } });
    } else if (query.status === "completed") {
      if (completedIds.length === 0) {
        return {
          items: [],
          pagination: { total: 0, page, limit, totalPages: 1 },
        };
      }
      andClauses.push({ _id: { $in: completedIds } });
    } else if (query.status === "not_started") {
      if (touchedIds.length > 0) {
        andClauses.push({ _id: { $nin: touchedIds } });
      }
    }
  }

  if (andClauses.length > 0) {
    filter.$and = andClauses;
  }

  const selectFields = [
    "_id title bannerUrl durationMinutes createdAt kind isPremium difficulty targetBandRange curriculum topicTags stats postSubmissionResources sections.skill sections.part sections.title sections.transcript sections.questionGroups.groupType sections.questionGroups.config.writingTaskType sections.questionGroups.config.sampleAnswer sections.questionGroups.questions.points",
    ...(!query.skill || query.skill === "speaking"
      ? ["sections.questionGroups.questions.prompt sections.questionGroups.config.cueCard"]
      : []),
  ].join(" ");

  const sortSpec = CATALOG_SORTS[query.sort ?? "curriculum"] ?? DEFAULT_CATALOG_SORT;

  const [exams, total] = await Promise.all([
    ExamModel.find(filter)
      .select(selectFields)
      .sort(sortSpec)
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
      "examId assignmentId status scores submittedAt questionCount startedAt updatedAt totalPoints correctCount wrongCount blankCount antiCheatReview"
    )
    .lean()) as unknown as IAttempt[];

  const attemptsByExam = new Map<string, typeof attempts>();
  const hiddenAssignmentIds = await resolveHiddenAssignmentIdSetFromAttempts(attempts);
  const isHidden = (attempt: IAttempt) => Boolean(
    attempt.assignmentId && hiddenAssignmentIds.has(attempt.assignmentId.toString())
  );
  const scoreExcluded = (attempt: IAttempt) => isHidden(attempt) ||
    OUTCOME_EXCLUDED_REVIEW_STATUSES.some((status) => status === attempt.antiCheatReview?.status);
  const writingExams = new Set(exams.filter((exam) => exam.sections.some(
    ({ skill }) => skill === "writing"
  )).map((exam) => exam._id.toString()));
  const writingAttemptIds = attempts.filter((attempt) => attempt.status !== "in_progress"
    && writingExams.has(attempt.examId.toString()) && !scoreExcluded(attempt)).map(({ _id }) => _id);
  const writingReviews = writingAttemptIds.length ? await WritingReviewModel.find({
    attemptId: { $in: writingAttemptIds },
  }).select("attemptId overallWritingScore").lean() : [];
  const writingBands = new Map(writingReviews.map((review) =>
    [review.attemptId.toString(), review.overallWritingScore]));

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
          const getObjectiveScore = (attempt: IAttempt) => {
            const score = attempt.scores;
            const points = totalPoints > 0 ? attempt.totalPoints || totalPoints : 0;
            if (points <= 0 || (score?.listeningRaw == null && score?.readingRaw == null)) {
              return undefined;
            }
            const rawScore = (score.listeningRaw ?? 0) + (score.readingRaw ?? 0);
            return { rawScore, totalPoints: points, percentage: Math.round(rawScore / points * 100) };
          };
          const best = submittedAttempts
            .filter((attempt) => !scoreExcluded(attempt))
            .flatMap((attempt) => getObjectiveScore(attempt) ?? [])
            .sort((a, b) => b.percentage - a.percentage || b.rawScore - a.rawScore)[0];
          const latestWritingBand = writingBands.get(latest._id.toString());
          const practiceWritingBands = submittedAttempts.flatMap((attempt) => {
            const band = writingBands.get(attempt._id.toString());
            return band === undefined ? [] : [band];
          });

          progress = {
            status: "completed",
            attemptId: latest._id.toString(),
            lastSubmittedAt: latest.submittedAt,
            attemptsCount: submittedAttempts.length,
            ...(isHidden(latest) ? { showScore: false } : {}),
            ...(scoreExcluded(latest) ? {} : {
              ...getObjectiveScore(latest),
              correctCount: latest.correctCount,
              wrongCount: latest.wrongCount,
              blankCount: latest.blankCount,
              ...(writingExams.has(exam._id.toString()) ? {
                writingReviewStatus: latestWritingBand === undefined ? "pending" : "graded",
                latestWritingBand,
              } : {}),
            }),
            ...(best ? { bestPercentage: best.percentage, bestRawScore: best.rawScore } : {}),
            ...(practiceWritingBands.length ? { bestWritingBand: Math.max(...practiceWritingBands) } : {}),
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
          const wt = (group.config as { writingTaskType?: unknown } | undefined)?.writingTaskType;
          if (typeof wt === "string" && wt && !questionTypes.includes(wt)) {
            questionTypes.push(wt);
          }
        }
      }

      const isSpeakingItem =
        skills.includes("speaking") && (!query.skill || query.skill === "speaking");
      const previewQuestions = isSpeakingItem
        ? buildSpeakingPreviewQuestions(exam.sections)
        : undefined;

      return {
        examId: exam._id.toString(),
        title: exam.title,
        bannerUrl: await resolveBannerUrl(exam.bannerUrl),
        durationMinutes: exam.durationMinutes,
        createdAt: exam.createdAt,
        questionCount: totalQCount,
        totalPoints,
        kind: "practice",
        ...(exam.difficulty ? { difficulty: exam.difficulty } : {}),
        ...(exam.targetBandRange ? { targetBandRange: exam.targetBandRange } : {}),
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
        totalAttempts: exam.stats?.submittedAttemptCount ?? 0,
        topicTags: Array.isArray(exam.topicTags) ? exam.topicTags : [],
        ...(previewQuestions !== undefined ? { previewQuestions } : {}),
        progress,
      };
    })
  );

  return { items, pagination };
}

/**
 * Top 50 topic tags across published practice exams (optionally filtered by skill).
 */
export async function getPracticeTopics(
  query: TopicsQuery = {}
): Promise<PracticeTopicsResponse> {
  const match: Record<string, unknown> = {
    $or: [{ kind: "practice" }, { type: "practice" }],
    status: "published",
    purpose: { $ne: "placement" },
    topicTags: { $exists: true, $ne: [] },
  };
  if (query.skill) {
    match["sections.skill"] = query.skill;
  }

  const rows = await ExamModel.aggregate<{ _id: string; count: number }>([
    { $match: match },
    { $unwind: "$topicTags" },
    { $group: { _id: "$topicTags", count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 50 },
  ]);

  return {
    items: rows.map((row) => ({
      tag: row._id,
      count: row.count,
    })),
  };
}

/**
 * Practice heatmap for student (Asia/Ho_Chi_Minh UTC+7)
 */
export async function getPracticeHeatmap(
  currentUser: { id: string; role: string; teacherMode?: TeacherMode },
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
  const defaultDayOffset = query.days === undefined ? -180 : 1 - query.days;
  let from = query.from ?? query.startDate ?? addDays(to, defaultDayOffset);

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
    "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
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
  const dayStatsMap = new Map<string, SkillPracticeCounts & { attemptsCount: number }>();

  for (const attempt of attempts) {
    const exam = attempt.examId;
    const kind = attempt.examKind ?? exam?.kind ?? exam?.type ?? "mock";
    if (kind !== "practice") continue; // Exclude mocks!

    const ts = attempt.submittedAt;
    if (!ts) continue;

    const dateKey = toVnDateKey(ts);

    let stats = dayStatsMap.get(dateKey);
    if (!stats) {
      stats = { listening: 0, reading: 0, writing: 0, speaking: 0, attemptsCount: 0 };
      dayStatsMap.set(dateKey, stats);
    }

    stats.attemptsCount++;
    const skills = attempt.skills && attempt.skills.length > 0
      ? attempt.skills
      : (exam?.sections ?? []).map((s) => s.skill);

    if (skills.includes("listening")) stats.listening += 1;
    if (skills.includes("reading")) stats.reading += 1;
    // Writing and speaking have no auto score, but the practice activity still counts.
    if (skills.includes("writing")) stats.writing += 1;
    if (skills.includes("speaking")) stats.speaking += 1;
  }

  // Build full days list
  const days: HeatmapDay[] = [];
  let cursor = from;

  while (cursor <= to) {
    const stats = dayStatsMap.get(cursor) ?? {
      listening: 0,
      reading: 0,
      writing: 0,
      speaking: 0,
      attemptsCount: 0,
    };

    days.push({
      date: cursor,
      status: deriveDailyPracticeStatus(stats.listening, stats.reading),
      listening: stats.listening,
      reading: stats.reading,
      writing: stats.writing,
      speaking: stats.speaking,
      attemptsCount: stats.attemptsCount,
    });

    cursor = addDays(cursor, 1);
  }

  // Calculate streaks (Writing-only practice days count toward activity streaks)
  const streak = calculatePracticeStreaks(
    days,
    todayKey,
    (day) => Boolean(day?.attemptsCount)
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
