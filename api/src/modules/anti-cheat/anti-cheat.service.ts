import mongoose from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import {
  assertTeacherCanViewAttempt,
  getTeacherAttemptScope,
} from "../../common/utils/attempt-access.util.js";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { ExamModel } from "../exams/exam.model.js";
import { UserModel, type TeacherMode } from "../users/user.model.js";
import { refreshAttemptRiskScore } from "./attempt-risk.js";
import { ExamEventModel } from "./exam-event.model.js";
import type { LogExamEventBody, SuspiciousReportQuery, TriageAttemptBody } from "./anti-cheat.validation.js";

export { computeAttemptRiskScore } from "./attempt-risk.js";

export interface SuspiciousCounts {
  tabSwitchOrBlur: number;
  fullscreenExit: number;
  paste: number;
}

export interface AntiCheatThresholds {
  tabSwitch: number;
  fullscreenExit: number;
  paste: number;
}

export interface LogExamEventResult {
  recorded: boolean;
  suspiciousFlag: boolean;
}

export function evaluateSuspicious(
  counts: SuspiciousCounts,
  thresholds: AntiCheatThresholds
): boolean {
  return (
    counts.tabSwitchOrBlur >= thresholds.tabSwitch ||
    counts.fullscreenExit >= thresholds.fullscreenExit ||
    counts.paste >= thresholds.paste
  );
}

export async function logEvent(
  data: LogExamEventBody,
  studentId: string
): Promise<LogExamEventResult> {
  const attempt = await AttemptModel.findById(data.attemptId);

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (attempt.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "ATTEMPT_NOT_OWNED",
      "Học sinh không có quyền truy cập bài làm này."
    );
  }

  if (attempt.status === "submitted" || attempt.isSubmitting) {
    throw new BadRequestError("EXAM_ALREADY_SUBMITTED", "Bài thi đã được nộp trước đó.");
  }

  if (
    attempt.status === "expired" ||
    (attempt.expiresAt &&
      Date.now() > attempt.expiresAt.getTime() + EXAM_GRACE_PERIOD_SECONDS * 1000)
  ) {
    throw new ForbiddenError(
      "EXAM_EXPIRED",
      "Thời gian làm bài thi đã kết thúc. Không thể ghi nhận sự kiện."
    );
  }

  // Practice không bật anti-cheat. Bỏ qua event để không đánh dấu suspicious
  // và không làm attempt biến mất khỏi heatmap.
  if (attempt.examKind === "practice") {
    return { recorded: false, suspiciousFlag: false };
  }

  // FIX-16: the authoritative timestamp is always server-side. A client-supplied
  // timestamp is preserved (untrusted) inside metadata.clientTimestamp.
  const metadata: Record<string, unknown> = { ...(data.metadata ?? {}) };
  if (data.timestamp) {
    metadata.clientTimestamp = data.timestamp;
  }

  await ExamEventModel.create({
    attemptId: attempt._id,
    studentId: new mongoose.Types.ObjectId(studentId),
    type: data.type,
    timestamp: new Date(),
    metadata,
  });

  const suspiciousNow = attempt.startedAt && attempt.expiresAt
    ? await refreshAttemptRiskScore(attempt, (attempt.expiresAt.getTime() - attempt.startedAt.getTime()) / 60_000)
    : undefined;

  return {
    recorded: true,
    suspiciousFlag: suspiciousNow ?? attempt.suspicious,
  };
}

export interface ExamEventSummary {
  totalEvents: number;
  tabSwitchOrBlur: number;
  fullscreenExit: number;
  paste: number;
  copy: number;
  cut: number;
  reload: number;
  contextMenu: number;
  interruption: number;
  suspicious: boolean;
}

export interface ExamEventItem {
  id: string;
  type: string;
  timestamp: Date;
  metadata?: Record<string, unknown>;
}

export interface AttemptEventsResult {
  attemptId: string;
  suspicious: boolean;
  summary: ExamEventSummary;
  events: ExamEventItem[];
}

export function summarizeEvents(
  events: { type: string }[],
  isSuspicious: boolean
): ExamEventSummary {
  let tabSwitchOrBlur = 0;
  let fullscreenExit = 0;
  let paste = 0;
  let copy = 0;
  let cut = 0;
  let reload = 0;
  let contextMenu = 0;
  let interruption = 0;

  for (const event of events) {
    switch (event.type) {
      case "TAB_SWITCH":
      case "WINDOW_BLUR":
        tabSwitchOrBlur += 1;
        break;
      case "FULLSCREEN_EXIT":
        fullscreenExit += 1;
        break;
      case "PASTE":
        paste += 1;
        break;
      case "COPY":
        copy += 1;
        break;
      case "CUT":
        cut += 1;
        break;
      case "RELOAD":
        reload += 1;
        break;
      case "CONTEXT_MENU":
        contextMenu += 1;
        break;
      case "INTERRUPTION":
        interruption += 1;
        break;
    }
  }

  return {
    totalEvents: events.length,
    tabSwitchOrBlur,
    fullscreenExit,
    paste,
    copy,
    cut,
    reload,
    contextMenu,
    interruption,
    suspicious: isSuspicious,
  };
}

export async function getAttemptEvents(
  attemptId: string,
  user: { id: string; role: string; teacherMode?: TeacherMode }
): Promise<AttemptEventsResult> {
  const attempt = await AttemptModel.findById(attemptId)
    .populate("examId", "createdBy")
    .populate("assignmentId", "teacherId classId");

  if (!attempt) {
    throw new NotFoundError("Bài làm không tồn tại.");
  }

  if (user.role === "student") {
    if (attempt.studentId.toString() !== user.id) {
      throw new ForbiddenError(
        "ATTEMPT_NOT_OWNED",
        "Bạn không có quyền truy cập sự kiện của bài thi này."
      );
    }
  } else {
    await assertTeacherCanViewAttempt(attempt, user.id, user.role, user.teacherMode);
  }

  const rawEvents = await ExamEventModel.find({ attemptId: attempt._id }).sort({
    timestamp: 1,
  });

  const summary = summarizeEvents(rawEvents, attempt.suspicious);

  const events: ExamEventItem[] = rawEvents.map((e) => ({
    id: e._id.toString(),
    type: e.type,
    timestamp: e.timestamp,
    metadata: e.metadata as Record<string, unknown> | undefined,
  }));

  return {
    attemptId: attempt._id.toString(),
    suspicious: attempt.suspicious,
    summary,
    events,
  };
}

export interface SuspiciousAttemptReport {
  attemptId: string;
  studentName: string;
  examTitle: string;
  submittedAt: Date | null;
  totalEvents: number;
  eventsByType: Record<string, number>;
}

export interface SuspiciousReportResult {
  items: SuspiciousAttemptReport[];
  total: number;
}

export async function getSuspiciousAttempts(
  userId: string,
  role: string,
  limit: number,
  teacherMode?: TeacherMode
): Promise<SuspiciousReportResult> {
  const query: Record<string, unknown> = { suspicious: true };

  if (role !== "admin") {
    const { scopeOr } = await getTeacherAttemptScope(userId, teacherMode);
    if (scopeOr.length === 0) {
      return { items: [], total: 0 };
    }
    query.$or = scopeOr;
  }

  const attempts = await AttemptModel.find(query)
    .select("_id examId studentId assignmentId submittedAt updatedAt")
    .populate("examId", "title createdBy")
    .populate("studentId", "fullName email")
    .populate("assignmentId", "teacherId")
    .sort({ updatedAt: -1 })
    .limit(limit);

  const attemptIds = attempts.map((attempt) => attempt._id);

  const eventCounts =
    attemptIds.length > 0
      ? await ExamEventModel.aggregate<{
          _id: { attemptId: mongoose.Types.ObjectId; type: string };
          count: number;
        }>([
          { $match: { attemptId: { $in: attemptIds } } },
          {
            $group: {
              _id: { attemptId: "$attemptId", type: "$type" },
              count: { $sum: 1 },
            },
          },
        ])
      : [];

  const countsByAttempt = new Map<string, Record<string, number>>();

  for (const row of eventCounts) {
    const key = row._id.attemptId.toString();
    const bucket = countsByAttempt.get(key) ?? {};
    bucket[row._id.type] = row.count;
    countsByAttempt.set(key, bucket);
  }

  const items: SuspiciousAttemptReport[] = attempts
    .map((attempt) => {
      const exam = attempt.examId as unknown as { title?: string } | null;
      const student = attempt.studentId as unknown as {
        fullName?: string;
        email?: string;
      } | null;
      const attemptIdStr = String(attempt._id);
      const eventsByType = countsByAttempt.get(attemptIdStr) ?? {};
      const totalEvents = Object.values(eventsByType).reduce(
        (acc, value) => acc + value,
        0
      );

      return {
        attemptId: attemptIdStr,
        studentName: student?.fullName ?? student?.email ?? "",
        examTitle: exam?.title ?? "",
        submittedAt: (attempt.submittedAt as Date | null) ?? null,
        totalEvents,
        eventsByType,
      };
    })
    .sort((a, b) => b.totalEvents - a.totalEvents);

  return { items, total: items.length };
}

export async function getTriageAttempts(
  userId: string,
  role: string,
  options: SuspiciousReportQuery,
  teacherMode?: TeacherMode
) {
  const { page = 1, limit, riskTier, reviewStatus, search, eventType, attemptStatus, sort } = options;
  const filters: Array<Record<string, unknown>> = [{
    $or: [
      { suspicious: true },
      { "antiCheatReview.riskScore": { $exists: true } },
      { "antiCheatReview.reviewedAt": { $exists: true } },
    ],
  }];
  if (role !== "admin") {
    const { scopeOr } = await getTeacherAttemptScope(userId, teacherMode);
    if (scopeOr.length === 0) return { items: [], pagination: { page, limit, total: 0, totalPages: 1 } };
    filters.push({ $or: scopeOr });
  }
  if (eventType && eventType !== "all") {
    filters.push({ _id: { $in: await ExamEventModel.distinct("attemptId", { type: eventType }) } });
  }
  if (search) {
    const pattern = new RegExp(escapeRegExp(search), "i");
    const [studentIds, examIds] = await Promise.all([
      UserModel.distinct("_id", { $or: [{ fullName: pattern }, { email: pattern }] }),
      ExamModel.distinct("_id", { title: pattern }),
    ]);
    filters.push({ $or: [{ studentId: { $in: studentIds } }, { examId: { $in: examIds } }] });
  }
  if (attemptStatus && attemptStatus !== "all") {
    filters.push({ status: attemptStatus === "submitted" ? { $in: ["submitted", "expired"] } : attemptStatus });
  }

  const pending = { "antiCheatReview.status": { $in: ["pending", null] } };
  const resolved = { "antiCheatReview.status": { $in: ["confirmed_violation", "dismissed_false_positive", "retake_required"] } };
  const medium = { $or: [
    { "antiCheatReview.riskTier": "medium" },
    { "antiCheatReview.riskTier": { $exists: false }, suspicious: true },
  ] };
  const laneFilters: Record<string, unknown>[] = [];
  if (riskTier && riskTier !== "all") {
    if (riskTier === "actionable") laneFilters.push({ $or: [{ "antiCheatReview.riskTier": "high" }, medium] });
    else laneFilters.push(riskTier === "medium" ? medium : { "antiCheatReview.riskTier": riskTier });
  }
  if (reviewStatus === "pending") laneFilters.push(pending);
  else if (reviewStatus === "resolved") laneFilters.push(resolved);
  else if (reviewStatus && reviewStatus !== "all") laneFilters.push({ "antiCheatReview.status": reviewStatus });

  const filter = { $and: [...filters, ...laneFilters] };
  const [attempts, total, counts] = await Promise.all([
    AttemptModel.find(filter)
      .select("studentId examId assignmentId startedAt expiresAt submittedAt status examKind scoringMode skills scores.overallBand antiCheatReview suspicious")
      .populate<{ studentId: { _id: mongoose.Types.ObjectId; fullName?: string; email?: string } | null }>("studentId", "fullName email")
      .populate<{ examId: { _id: mongoose.Types.ObjectId; title?: string; durationMinutes?: number; kind?: string } | null }>("examId", "title durationMinutes kind")
      .sort(sort === "recent_desc" ? { updatedAt: -1, _id: -1 } : { "antiCheatReview.riskScore": -1, submittedAt: -1, _id: -1 })
      .skip((page - 1) * limit).limit(limit).lean(),
    AttemptModel.countDocuments(filter),
    AttemptModel.aggregate<Record<"high" | "medium" | "low" | "pending" | "resolved", Array<{ count: number }>>>([
      { $match: { $and: filters } },
      { $facet: {
        high: [{ $match: { ...pending, "antiCheatReview.riskTier": "high" } }, { $count: "count" }],
        medium: [{ $match: { ...pending, ...medium } }, { $count: "count" }],
        low: [{ $match: { ...pending, "antiCheatReview.riskTier": "low" } }, { $count: "count" }],
        pending: [{ $match: pending }, { $count: "count" }],
        resolved: [{ $match: resolved }, { $count: "count" }],
      } },
    ]),
  ]);
  const eventCounts = attempts.length ? await ExamEventModel.aggregate<{
    _id: { attemptId: mongoose.Types.ObjectId; type: string }; count: number;
  }>([
    { $match: { attemptId: { $in: attempts.map((attempt) => attempt._id) } } },
    { $group: { _id: { attemptId: "$attemptId", type: "$type" }, count: { $sum: 1 } } },
  ]) : [];
  const byAttempt = new Map<string, Record<string, number>>();
  for (const row of eventCounts) {
    const id = row._id.attemptId.toString();
    const bucket = byAttempt.get(id) ?? {};
    bucket[row._id.type] = row.count;
    byAttempt.set(id, bucket);
  }
  const items = attempts.map((attempt) => {
    const review = attempt.antiCheatReview;
    const eventsByType = byAttempt.get(attempt._id.toString()) ?? {};
    return {
      attemptId: attempt._id.toString(),
      studentId: attempt.studentId?._id.toString() ?? "",
      studentName: attempt.studentId?.fullName ?? "",
      studentEmail: attempt.studentId?.email,
      examId: attempt.examId?._id.toString() ?? "",
      assignmentId: attempt.assignmentId?.toString() ?? null,
      examTitle: attempt.examId?.title ?? "",
      examKind: attempt.examKind ?? attempt.examId?.kind ?? "mock",
      skills: attempt.skills ?? [],
      attemptStatus: attempt.status,
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt ?? null,
      durationSeconds: attempt.submittedAt ? Math.max(0, Math.round((+attempt.submittedAt - +attempt.startedAt) / 1000)) : null,
      expectedDurationSeconds: (attempt.examId?.durationMinutes ?? 0) * 60,
      overallBand: attempt.examKind === "practice" || attempt.scoringMode === "raw" ? null : attempt.scores?.overallBand ?? null,
      studentBaselineBand: review?.studentBaselineBand ?? null,
      totalEvents: Object.values(eventsByType).reduce((sum, count) => sum + count, 0),
      eventsByType,
      riskScore: review?.riskScore ?? (attempt.suspicious ? 30 : 0),
      riskTier: review?.riskTier ?? (attempt.suspicious ? "medium" : "low"),
      riskReasons: review?.riskReasons ?? (attempt.suspicious ? ["Đã gắn cờ theo ngưỡng cũ"] : []),
      reasonTags: review?.reasonTags ?? [],
      riskContributions: review?.riskContributions,
      clusterCount: review?.clusterCount ?? 0,
      antiCheatReview: {
        status: review?.status ?? "pending",
        reviewedBy: review?.reviewedBy?.toString() ?? null,
        reviewedAt: review?.reviewedAt ?? null,
        note: review?.note ?? null,
      },
    };
  });
  const count = counts[0];
  const summaryCounts = {
    high: count?.high[0]?.count ?? 0, medium: count?.medium[0]?.count ?? 0, low: count?.low[0]?.count ?? 0,
    pending: count?.pending[0]?.count ?? 0, resolved: count?.resolved[0]?.count ?? 0,
  };
  return { items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), summaryCounts } };
}

export async function reviewAttempt(attemptId: string, reviewerId: string, data: TriageAttemptBody) {
  const attempt = await AttemptModel.findByIdAndUpdate(attemptId, {
    $set: {
      "antiCheatReview.status": data.status,
      "antiCheatReview.reviewedBy": reviewerId,
      "antiCheatReview.reviewedAt": new Date(),
      ...(data.note !== undefined ? { "antiCheatReview.note": data.note } : {}),
    },
  }, { returnDocument: "after", runValidators: true, timestamps: false }).select("antiCheatReview");
  if (!attempt) throw new NotFoundError("Bài làm không tồn tại.");
  return { attemptId, antiCheatReview: attempt.antiCheatReview };
}

