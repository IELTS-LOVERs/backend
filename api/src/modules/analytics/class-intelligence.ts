import type { Types } from "mongoose";
import { roundIeltsBand } from "../../common/utils/ielts-calculator.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { type IAttemptResultDetail, type IAttemptScores } from "../attempts/attempt.model.js";
import { countsTowardMockBand, findNonBandSpeakingAttemptIds } from "../attempts/attempt-band.util.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { addDays, getMondayKey, toVnDateKey } from "../practice/vn-date.util.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";
import { summarizeMastery, writingCriteriaAverage } from "./student-intelligence.js";

type Student = { _id: Types.ObjectId; fullName?: string; targetBand?: number };
export type ClassLearningAttempt = {
  _id?: Types.ObjectId;
  studentId: Types.ObjectId;
  assignmentId?: Types.ObjectId;
  status?: string;
  submittedAt?: Date;
  isLateSubmission?: boolean;
  examKind?: "mock" | "practice";
  examPurpose?: "standard" | "placement";
  examId?: unknown;
  scoringMode?: "band" | "raw";
  totalPoints?: number;
  scores?: IAttemptScores;
  resultDetails?: IAttemptResultDetail[];
};
export type ClassAnalyticsRange = "30d" | "90d" | "all";
const DAY_MS = 86_400_000;
const mean = (values: Array<number | undefined>) => {
  const valid = values.filter((value): value is number => value !== undefined);
  return valid.length ? Math.round(valid.reduce((sum, value) => sum + value, 0) / valid.length * 10) / 10 : null;
};
const isPractice = (attempt: ClassLearningAttempt) => attempt.examKind === "practice" || attempt.scoringMode === "raw";
const raw = (attempt: ClassLearningAttempt) => (attempt.scores?.listeningRaw ?? 0) + (attempt.scores?.readingRaw ?? 0);
const avgAccuracy = (attempts: ClassLearningAttempt[]) => {
  const eligible = attempts.filter((row) => isPractice(row) && (row.totalPoints ?? 0) > 0);
  const total = eligible.reduce((sum, row) => sum + (row.totalPoints ?? 0), 0);
  return total ? Math.round(eligible.reduce((sum, row) => sum + raw(row), 0) / total * 100) : null;
};

export async function getClassIntelligence(
  classId: string,
  students: Student[],
  attempts: ClassLearningAttempt[],
  targetBand: number | null,
  range: ClassAnalyticsRange
) {
  const now = new Date();
  const today = toVnDateKey(now);
  const since = range === "all" ? undefined : new Date(+now - (range === "30d" ? 30 : 90) * DAY_MS);
  const thirtyDaysAgo = new Date(+now - 30 * DAY_MS);
  const eligibleIds = attempts.flatMap((attempt) => attempt._id ? [attempt._id] : []);
  const excludedSpeakingAttemptIds = await findNonBandSpeakingAttemptIds(students.map((student) => student._id));
  const [assignments, speaking, reviews] = await Promise.all([
    AssignmentModel.find({ classId, ...(since ? { assignedAt: { $gte: since } } : {}) })
      .select("_id examId assignedAt deadline").populate("examId", "title kind scoringMode")
      .sort({ assignedAt: 1, _id: 1 }).lean(),
    SpeakingEvaluationModel.find({
      classId,
      countsTowardBand: { $ne: false },
      ...(excludedSpeakingAttemptIds.length ? { attemptId: { $nin: excludedSpeakingAttemptIds } } : {}),
      ...(since ? { evaluatedAt: { $gte: since } } : {}),
    })
      .select("studentId evaluatedAt overallBand").lean(),
    eligibleIds.length ? WritingReviewModel.find({ attemptId: { $in: eligibleIds } })
      .select("task1.criteria task2.criteria errorTags").lean() : [],
  ]);
  const byStudent = new Map<string, ClassLearningAttempt[]>();
  const byAssignment = new Map<string, ClassLearningAttempt[]>();
  const byWeek = new Map<string, ClassLearningAttempt[]>();
  const speakingByWeek = new Map<string, number[]>();
  const groups = new Map<string, Parameters<typeof summarizeMastery>[0]>();
  for (const attempt of attempts) {
    const studentId = attempt.studentId.toString();
    const studentAttempts = byStudent.get(studentId) ?? [];
    studentAttempts.push(attempt);
    byStudent.set(studentId, studentAttempts);
    if (attempt.assignmentId) {
      const assignmentId = attempt.assignmentId.toString();
      const assignmentAttempts = byAssignment.get(assignmentId) ?? [];
      assignmentAttempts.push(attempt);
      byAssignment.set(assignmentId, assignmentAttempts);
    }
    if (attempt.submittedAt && (!since || attempt.submittedAt >= since)) {
      const week = getMondayKey(toVnDateKey(attempt.submittedAt));
      const weekAttempts = byWeek.get(week) ?? [];
      weekAttempts.push(attempt);
      byWeek.set(week, weekAttempts);
      for (const detail of attempt.resultDetails ?? []) {
        if (!detail.groupType || (detail.skill !== "reading" && detail.skill !== "listening")) continue;
        const key = `${detail.skill}:${detail.groupType}`;
        const group = groups.get(key) ?? {
          skill: detail.skill, groupType: detail.groupType, totalQuestions: 0,
          correctCount: 0, wrongCount: 0, blankCount: 0, recent: [],
        };
        group.totalQuestions += 1;
        if (!detail.studentAnswer?.trim()) group.blankCount += 1;
        else if (detail.isCorrect) group.correctCount += 1;
        else group.wrongCount += 1;
        if (group.recent.length < 10) group.recent.push(detail.isCorrect ? 1 : 0);
        groups.set(key, group);
      }
    }
  }
  for (const entry of speaking) {
    const key = getMondayKey(toVnDateKey(entry.evaluatedAt));
    const values = speakingByWeek.get(key) ?? [];
    values.push(entry.overallBand);
    speakingByWeek.set(key, values);
  }
  const assignmentSeries = assignments.flatMap((assignment) => {
    if (!assignment.assignedAt) return [];
    const assignmentId = assignment._id.toString();
    const rows = byAssignment.get(assignmentId) ?? [];
    // Only one result per student contributes to each assignment trend point.
    const studentsSeen = new Set<string>();
    const uniqueRows = rows.filter((row) => {
      const id = row.studentId.toString();
      if (studentsSeen.has(id)) return false;
      studentsSeen.add(id);
      return true;
    });
    const exam = assignment.examId as unknown as { title?: string; kind?: "mock" | "practice"; scoringMode?: "band" | "raw" } | null;
    const examKind = exam?.kind === "practice" || exam?.scoringMode === "raw" ? "practice" : "mock";
    const mock = uniqueRows.filter(countsTowardMockBand);
    const bands = mock.flatMap((row) => typeof row.scores?.overallBand === "number" ? [row.scores.overallBand] : []).sort((a, b) => a - b);
    const middle = Math.floor(bands.length / 2);
    const medianBand = !bands.length ? null : bands.length % 2 ? bands[middle] : (bands[middle - 1] + bands[middle]) / 2;
    return [{
      assignmentId, title: exam?.title ?? "Bài giao", date: assignment.assignedAt,
      label: toVnDateKey(assignment.assignedAt).slice(5).split("-").reverse().join("/"), examKind,
      meanBand: mean(bands), medianBand,
      listeningMean: mean(mock.map((row) => row.scores?.listeningBand)),
      readingMean: mean(mock.map((row) => row.scores?.readingBand)),
      writingMean: mean(mock.map((row) => row.scores?.writingBand)),
      meanPracticePct: avgAccuracy(uniqueRows),
      submittedCount: studentsSeen.size, totalStudents: students.length,
      submissionRatePct: students.length ? Math.round(studentsSeen.size / students.length * 100) : 0,
    }];
  });
  const detectedWeeks = [...new Set([...byWeek.keys(), ...speakingByWeek.keys()])].sort();
  const weeklySeries = [] as Array<{
    weekKey: string; label: string; mockMeanBand: number | null;
    practiceAccuracyPct: number | null; speakingMeanBand: number | null; activeStudentsCount: number;
  }>;
  const firstWeek = detectedWeeks[0];
  if (firstWeek) {
    const lastWeek = getMondayKey(today);
    for (let week = firstWeek; week <= lastWeek; week = addDays(week, 7)) {
      const rows = byWeek.get(week) ?? [];
      weeklySeries.push({
        weekKey: week, label: week.slice(5).split("-").reverse().join("/"),
        mockMeanBand: mean(rows.filter(countsTowardMockBand).map((item) => item.scores?.overallBand)),
        practiceAccuracyPct: avgAccuracy(rows),
        speakingMeanBand: mean(speakingByWeek.get(week) ?? []),
        activeStudentsCount: new Set(rows.map((row) => row.studentId.toString())).size,
      });
    }
  }
  const deadlines = assignments.filter(({ deadline }) => deadline && deadline >= thirtyDaysAgo && deadline <= now);
  const studentQuadrants = students.map((student) => {
    const studentId = student._id.toString();
    const history = byStudent.get(studentId) ?? [];
    const recentMockBands = history.filter((row) => countsTowardMockBand(row) && row.scores?.overallBand != null)
      .slice(0, 3).map((row) => row.scores!.overallBand!);
    const rollingBand = recentMockBands.length ? roundIeltsBand(recentMockBands.reduce((a, b) => a + b, 0) / recentMockBands.length) : null;
    const practiceAccuracyPct = avgAccuracy(history.slice(0, 30));
    const target = student.targetBand ?? targetBand ?? 6.5;
    const sessionsLast14d = history.filter((row) => row.submittedAt && +row.submittedAt >= +now - 14 * DAY_MS).length;
    const onTime = deadlines.filter((assignment) => history.some((row) =>
      row.assignmentId?.toString() === assignment._id.toString()
      && row.status !== "expired" && !row.isLateSubmission
      && row.submittedAt && assignment.deadline && row.submittedAt <= assignment.deadline
    )).length;
    const onTimeCompletionRatePct = deadlines.length ? Math.round(onTime / deadlines.length * 100) : 0;
    const doingWell = rollingBand !== null ? rollingBand >= target - 0.5 : (practiceAccuracyPct ?? 0) >= 70;
    const engaged = onTimeCompletionRatePct >= 75 || sessionsLast14d >= 4;
    const quadrant = doingWell ? (engaged ? "exceeding" : "potential_discipline") : (engaged ? "needs_methodology" : "high_risk");
    const daysInactive = history[0]?.submittedAt ? Math.floor((+now - +history[0].submittedAt) / DAY_MS) : null;
    return {
      studentId, fullName: student.fullName ?? "", rollingBand, practiceAccuracyPct, targetBand: target,
      onTimeCompletionRatePct, sessionsLast14d, quadrant,
      mockSampleCount: recentMockBands.length, assignmentSampleCount: deadlines.length,
      atRiskSignals: [
        ...(daysInactive === null || daysInactive >= 14 ? ["INACTIVE_14D"] : daysInactive >= 7 ? ["INACTIVE_7D"] : []),
        ...(deadlines.length - onTime >= 2 ? ["MISSED_DEADLINES"] : []),
      ],
    } as const;
  });
  const bands = new Map<number, number>();
  for (const { rollingBand } of studentQuadrants) {
    if (rollingBand !== null) bands.set(rollingBand, (bands.get(rollingBand) ?? 0) + 1);
  }
  return {
    targetBand, assignmentSeries, weeklySeries, studentQuadrants,
    bandHistogram: [...bands].sort(([a], [b]) => a - b).map(([band, count]) => ({ bucket: band.toFixed(1), count })),
    groupTypeBottlenecks: [...groups.values()].map(summarizeMastery)
      .sort((a, b) => a.accuracyPct - b.accuracyPct),
    writingCriteriaAverage: writingCriteriaAverage(reviews),
    speakingAverage: mean(speaking.map((entry) => entry.overallBand)),
  };
}
