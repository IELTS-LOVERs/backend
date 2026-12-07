import type { Types } from "mongoose";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { csvEscape } from "../../common/utils/csv.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel, OUTCOME_EXCLUDED_REVIEW_STATUSES } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { getStudentIntelligence, summarizeMastery } from "../analytics/student-intelligence.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { serializeSpeakingEvaluation } from "../speaking/speaking.routes.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { UserModel } from "../users/user.model.js";
import {
  addDays,
  deriveDailyPracticeStatus,
  getMondayKey,
  toVnDateKey,
  VN_TIMEZONE,
  vnDayEndUtc,
  vnDayStartUtc,
  type DailyPracticeStatus,
} from "./vn-date.util.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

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

export function isObjectivePracticeAttempt(attempt: {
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

  const cls = await ClassModel.findById(classId)
    .select("name code teacherId students")
    .populate<{
      students?: Array<{ _id: Types.ObjectId; fullName: string; email: string }>;
    }>("students", "fullName email")
    .lean();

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

  const normalizedStudentFilter = studentIdFilter?.trim() || undefined;
  const studentList = normalizedStudentFilter
    ? (cls.students ?? []).filter((s) => s._id.toString() === normalizedStudentFilter)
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
  const attempts =
    studentIds.length > 0
      ? await AttemptModel.find({
          studentId: { $in: studentIds },
          status: { $in: ["submitted", "expired"] },
          "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
          $or: [
            { submittedAt: { $gte: startUtc, $lte: endUtc } },
            { assignmentId: { $in: assignmentIds } },
          ],
        })
          .select(
            "_id studentId status assignmentId submittedAt examKind examId skills scores totalPoints questionCount"
          )
          .populate<{
            examId: { kind?: string; type?: string; sections?: Array<{ skill: string }> };
          }>("examId", "kind type sections.skill")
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

    const completionRate =
      assignmentsDueCount > 0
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
      mockAverageBand =
        Math.round((mockBands.reduce((a, b) => a + b, 0) / mockBands.length) * 10) / 10;
    }

    // Daily cells
    const days: WeeklyReportDayCell[] = weekDayKeys.map((dayKey) => {
      const dayPractice = weekPracticeAttempts.filter(
        (a) => a.submittedAt && toVnDateKey(a.submittedAt) === dayKey
      );
      const dayMock = weekMockAttempts.filter(
        (a) => a.submittedAt && toVnDateKey(a.submittedAt) === dayKey
      );

      let listening = 0;
      let reading = 0;
      let writing = 0;

      for (const p of dayPractice) {
        const skills =
          p.skills && p.skills.length > 0
            ? p.skills
            : (p.examId?.sections ?? []).map((s) => s.skill);
        if (skills.includes("listening")) listening += 1;
        if (skills.includes("reading")) reading += 1;
        if (skills.includes("writing")) writing += 1;
      }

      return {
        date: dayKey,
        status: deriveDailyPracticeStatus(listening, reading),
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

  const totalsCompletionRate =
    totalDueAll > 0 ? Math.round((totalCompletedAll / totalDueAll) * 100) / 100 : null;

  return {
    class: {
      id: cls._id.toString(),
      name: cls.name,
      code: cls.code ?? "",
    },
    week: {
      from: mondayKey,
      to: sundayKey,
      timezone: VN_TIMEZONE,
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

export async function getIndividualWeeklyReport(
  currentUser: { id: string; role: string }, classId: string, studentId: string, weekStart?: string
) {
  const report = await getClassWeeklyReport(currentUser, classId, weekStart, studentId);
  const learner = report.students[0];
  if (!learner) throw new NotFoundError("Học viên không thuộc lớp học này.");
  const period = { $gte: vnDayStartUtc(report.week.from), $lte: vnDayEndUtc(report.week.to) };
  const [student, clsMeta, attempts, speaking, intelligence] = await Promise.all([
    UserModel.findById(studentId).select("targetBand examDate").lean(),
    ClassModel.findById(classId)
      .select("teacherId")
      .populate<{ teacherId?: { fullName?: string } }>("teacherId", "fullName")
      .lean(),
    AttemptModel.find({
      studentId, status: { $in: ["submitted", "expired"] }, submittedAt: period,
      "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
    }).select("_id assignmentId status isLateSubmission submittedAt resultDetails")
      .populate("assignmentId", "classId studentId deadline").sort({ submittedAt: -1, _id: -1 }).lean(),
    SpeakingEvaluationModel.findOne({
      classId,
      studentId,
      countsTowardBand: { $ne: false },
      evaluatedAt: period,
    })
      .sort({ evaluatedAt: -1, _id: -1 }).lean(),
    getStudentIntelligence(studentId, [], null),
  ]);
  const writing = attempts.length ? await WritingReviewModel.findOne({
    attemptId: { $in: attempts.map((attempt) => attempt._id) },
  }).sort({ gradedAt: -1, updatedAt: -1 }).select("overallWritingScore generalFeedback").lean() : null;
  const groups = new Map<string, Parameters<typeof summarizeMastery>[0]>();
  const lateAssignments = new Set<string>();
  for (const attempt of attempts) {
    const assignment = attempt.assignmentId as unknown as {
      _id: Types.ObjectId; classId?: Types.ObjectId; studentId?: Types.ObjectId; deadline?: Date;
    } | null;
    if (assignment && (assignment.classId?.toString() === classId || assignment.studentId?.toString() === studentId)
      && (attempt.status === "expired" || attempt.isLateSubmission
        || (attempt.submittedAt && assignment.deadline && attempt.submittedAt > assignment.deadline))) {
      lateAssignments.add(assignment._id.toString());
    }
    for (const detail of attempt.resultDetails ?? []) {
      if (!detail.groupType || (detail.skill !== "listening" && detail.skill !== "reading")) continue;
      const key = `${detail.skill}:${detail.groupType}`;
      const group = groups.get(key) ?? {
        skill: detail.skill, groupType: detail.groupType, totalQuestions: 0, correctCount: 0, wrongCount: 0, blankCount: 0, recent: [],
      };
      group.totalQuestions += 1;
      if (!detail.studentAnswer?.trim()) group.blankCount += 1;
      else if (detail.isCorrect) group.correctCount += 1;
      else group.wrongCount += 1;
      if (group.recent.length < 10) group.recent.push(detail.isCorrect ? 1 : 0);
      groups.set(key, group);
    }
  }
  const weakestGroupType = [...groups.values()].map(summarizeMastery)
    .filter((group) => group.masteryStatus === "bottleneck")
    .sort((a, b) => a.accuracyPct - b.accuracyPct || b.totalQuestions - a.totalQuestions)[0] ?? null;

  const teacherName = clsMeta?.teacherId?.fullName ?? undefined;
  const rollingSkills = intelligence.rollingMockBand;
  const recentWritingFeedback = writing?.generalFeedback ?? null;
  const speakingEvaluation = speaking
    ? {
        ...serializeSpeakingEvaluation(speaking),
        className: report.class.name,
        ...(teacherName ? { teacherName } : {}),
      }
    : null;

  const formatShortDate = (isoDate: string) => {
    const [, month, day] = isoDate.split("-");
    return day && month ? `${day}/${month}` : isoDate;
  };
  const skillsSummary = [
    typeof rollingSkills.listening === "number" ? `L ${rollingSkills.listening}` : null,
    typeof rollingSkills.reading === "number" ? `R ${rollingSkills.reading}` : null,
    typeof rollingSkills.writing === "number" ? `W ${rollingSkills.writing}` : null,
    typeof rollingSkills.speaking === "number" ? `S ${rollingSkills.speaking}` : null,
  ].filter(Boolean).join(" · ");
  const zaloPlainTextSummary = [
    `Báo cáo tuần · ${learner.student.fullName}`,
    `${report.class.name} · ${formatShortDate(report.week.from)} – ${formatShortDate(report.week.to)}`,
    `Đã nộp ${learner.assignmentsCompleted}/${learner.assignmentsDue} bài · Luyện tập ${learner.practiceAttempts} lượt${learner.practiceAccuracy !== null ? ` (${learner.practiceAccuracy}%)` : ""}`,
    skillsSummary ? `Phong độ gần đây: ${skillsSummary}` : null,
    weakestGroupType ? `Dạng cần luyện: ${weakestGroupType.groupType} (${weakestGroupType.accuracyPct}%)` : null,
    recentWritingFeedback ? `Writing: ${recentWritingFeedback}` : null,
    speakingEvaluation
      ? `Speaking Band ${speakingEvaluation.overallBand}${speakingEvaluation.nextFocus ? ` — ${speakingEvaluation.nextFocus}` : ""}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    class: report.class, week: report.week, ...learner,
    teacherName,
    rollingSkills,
    targetBand: student?.targetBand ?? null, examDate: student?.examDate ?? null,
    lateCount: lateAssignments.size, writingBand: writing?.overallWritingScore ?? null,
    writingFeedback: recentWritingFeedback,
    recentWritingFeedback,
    speakingBand: speaking?.overallBand ?? null,
    speakingEvaluation,
    nextFocus: speaking?.nextFocus ?? null, weakestGroupType,
    suggestedPractice: weakestGroupType ? { skill: weakestGroupType.skill, questionType: weakestGroupType.groupType } : null,
    zaloPlainTextSummary,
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

    const completionRateText =
      s.completionRate !== null ? `${Math.round(s.completionRate * 100)}%` : "—";

    const accuracyText =
      s.practiceAccuracy !== null ? `${s.practiceAccuracy}%` : "—";

    const bandText = s.mockAverageBand !== null ? String(s.mockAverageBand) : "—";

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
