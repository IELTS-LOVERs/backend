import { Types } from "mongoose";
import { roundIeltsBand } from "../../common/utils/ielts-calculator.js";
import { AttemptModel, OUTCOME_EXCLUDED_REVIEW_STATUSES, type IAttemptScores } from "../attempts/attempt.model.js";
import { findNonBandSpeakingAttemptIds } from "../attempts/attempt-band.util.js";
import { diagnoseAttemptPacing } from "../attempts/attempt-diagnostics.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel, type IWritingReview } from "../grading/writing-review.model.js";
import { addDays, calculatePracticeStreaks, toVnDateKey, VN_TIMEZONE, vnDayStartUtc } from "../practice/vn-date.util.js";
import { resolveHiddenPlacementAttemptIdsForStudent } from "../placement/placement-result.model.js";
import { serializeSpeakingEvaluation } from "../speaking/speaking.routes.js";
import { SpeakingEvaluationModel } from "../speaking/speaking-evaluation.model.js";

type Skill = "listening" | "reading";
type ScoreKey = "listeningBand" | "readingBand" | "writingBand" | "overallBand";
type ResultRow = {
  skill: Skill;
  groupType: string;
  totalQuestions: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  recent: number[];
};
type ScoredAttempt = { scores: IAttemptScores; submittedAt: Date };

export function summarizeMastery(row: ResultRow) {
  const { recent, ...counts } = row;
  const accuracyPct = Math.round(row.correctCount / row.totalQuestions * 100);
  const recentAccuracyPct = row.totalQuestions >= 10 && recent.length > 0
    ? Math.round(recent.reduce((sum, outcome) => sum + outcome, 0) / recent.length * 100) : null;
  return {
    ...counts, accuracyPct, errorRatePct: 100 - accuracyPct, recentAccuracyPct,
    trendDelta: recentAccuracyPct === null ? null : recentAccuracyPct - accuracyPct,
    masteryStatus: row.totalQuestions < 5 ? "insufficient_data"
      : accuracyPct >= 80 ? "strong" : accuracyPct >= 60 ? "improving" : "bottleneck",
  } as const;
}

export function writingCriteriaAverage(reviews: ReadonlyArray<Pick<IWritingReview, "task1" | "task2" | "errorTags">>) {
  if (!reviews.length) return null;
  const criteria = reviews.flatMap((review) => [
    ...(review.task1?.criteria ? [{ ...review.task1.criteria, taOrTr: review.task1.criteria.ta }] : []),
    ...(review.task2?.criteria ? [{ ...review.task2.criteria, taOrTr: review.task2.criteria.tr }] : []),
  ]);
  const avg = (key: "taOrTr" | "cc" | "lr" | "gra") => criteria.length
    ? Math.round(criteria.reduce((sum, item) => sum + item[key], 0) / criteria.length * 10) / 10 : null;
  const tags = new Map<string, number>();
  for (const review of reviews) for (const tag of review.errorTags ?? []) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  return {
    taOrTr: avg("taOrTr"), cc: avg("cc"), lr: avg("lr"), gra: avg("gra"),
    reviewCount: reviews.length,
    topErrorTags: [...tags].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5)
      .map(([tag, count]) => ({ tag, count })),
  };
}

const scored = (key: ScoreKey) => [
  { $match: { isPractice: false, isPlacement: { $ne: true }, [`scores.${key}`]: { $type: "number" } } },
  ...(key === "overallBand" ? [{ $match: {
    "scores.listeningBand": { $type: "number" }, "scores.readingBand": { $type: "number" },
    "scores.writingBand": { $type: "number" },
  } }] : []),
  { $limit: 3 }, { $project: { scores: 1, submittedAt: 1 } },
];

const practice = { $match: { isPractice: true } };
const practiceSums = {
  attemptsCount: { $sum: 1 },
  questionsPracticed: { $sum: { $ifNull: ["$questionCount", 0] } },
  points: { $sum: { $ifNull: ["$totalPoints", 0] } },
  raw: { $sum: { $add: [{ $ifNull: ["$scores.listeningRaw", 0] }, { $ifNull: ["$scores.readingRaw", 0] }] } },
};
const answered = { $ne: [{ $trim: { input: { $ifNull: ["$resultDetails.studentAnswer", ""] } } }, ""] };
type SummaryRow = { attemptsCount: number; questionsPracticed: number; points: number; raw: number };
type PacingRow = {
  startedAt: Date; submittedAt: Date; durationMinutes: number;
  questionCount: number; blankCount: number; wrongCount: number;
};

export async function getStudentIntelligence(
  studentId: string,
  hiddenAssignmentIds: ReadonlyArray<string>,
  targetBand: number | null,
  examDate?: Date,
  options?: { excludeHiddenPlacement?: boolean }
) {
  const id = new Types.ObjectId(studentId);
  const hidden = hiddenAssignmentIds.map((value) => new Types.ObjectId(value));
  let hiddenPlacementIds: Types.ObjectId[] = [];
  if (options?.excludeHiddenPlacement) {
    const hiddenPlacementSet = await resolveHiddenPlacementAttemptIdsForStudent(studentId);
    hiddenPlacementIds = [...hiddenPlacementSet]
      .filter((value) => Types.ObjectId.isValid(value))
      .map((value) => new Types.ObjectId(value));
  }
  const match = {
    studentId: id, submittedAt: { $type: "date" }, status: { $in: ["submitted", "expired"] },
    assignmentId: { $nin: hidden },
    ...(hiddenPlacementIds.length > 0 ? { _id: { $nin: hiddenPlacementIds } } : {}),
    "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
  };
  const hiddenAttemptDocs =
    hidden.length > 0
      ? ((await AttemptModel.find({
          studentId: id,
          assignmentId: { $in: hidden },
        })
          .select("_id")
          .lean()) as unknown as Array<{ _id: Types.ObjectId }>)
      : [];
  const hiddenAttemptIds = [
    ...hiddenAttemptDocs.map((a) => a._id),
    ...hiddenPlacementIds,
    ...await findNonBandSpeakingAttemptIds([id]),
  ];
  const speakingFilter: Record<string, unknown> = {
    studentId,
    countsTowardBand: { $ne: false },
    ...(hiddenAttemptIds.length > 0
      ? { attemptId: { $nin: hiddenAttemptIds } }
      : {}),
  };

  const [facetRows, reviews, speaking, speakingEvaluationsCount] = await Promise.all([
    AttemptModel.aggregate<{
      listening: ScoredAttempt[]; reading: ScoredAttempt[]; writing: ScoredAttempt[]; overall: ScoredAttempt[];
      baseline: ScoredAttempt[]; mastery: ResultRow[]; summary: SummaryRow[]; practiceDays: { _id: string }[];
      counts: Array<{ count: number }>; pacing: PacingRow[]; skillAccuracy: Array<{ _id: Skill; total: number; correct: number }>;
    }>([
      { $match: match },
      { $sort: { submittedAt: -1, _id: -1 } },
      { $lookup: { from: ExamModel.collection.name, localField: "examId", foreignField: "_id",
        pipeline: [{ $project: { kind: 1, purpose: 1, scoringMode: 1, durationMinutes: 1 } }], as: "examMeta" } },
      { $set: {
        isPractice: { $or: [
          { $eq: [{ $ifNull: ["$examKind", { $first: "$examMeta.kind" }] }, "practice"] },
          { $eq: [{ $ifNull: ["$scoringMode", { $first: "$examMeta.scoringMode" }] }, "raw"] },
        ] },
        isPlacement: {
          $eq: [
            {
              $ifNull: [
                "$examPurpose",
                { $ifNull: [{ $first: "$examMeta.purpose" }, "standard"] },
              ],
            },
            "placement",
          ],
        },
        durationMinutes: { $ifNull: [{ $first: "$examMeta.durationMinutes" }, 0] },
      } },
      { $facet: {
        listening: scored("listeningBand"), reading: scored("readingBand"),
        writing: scored("writingBand"), overall: scored("overallBand"),
        baseline: [
          { $match: { isPractice: false, isPlacement: { $ne: true }, $or: [
            { "scores.listeningBand": { $type: "number" } }, { "scores.readingBand": { $type: "number" } },
            { "scores.writingBand": { $type: "number" } },
          ] } },
          { $sort: { submittedAt: 1, _id: 1 } }, { $limit: 1 }, { $project: { scores: 1, submittedAt: 1 } },
        ],
        counts: [{ $match: { isPractice: false, isPlacement: { $ne: true } } }, { $count: "count" }],
        summary: [practice, { $group: { _id: null, ...practiceSums } }],
        practiceDays: [practice, { $group: { _id: {
          $dateToString: { format: "%Y-%m-%d", date: "$submittedAt", timezone: VN_TIMEZONE },
        } } }],
        mastery: [
          { $unwind: "$resultDetails" },
          { $match: { "resultDetails.skill": { $in: ["listening", "reading"] }, "resultDetails.groupType": { $type: "string" } } },
          { $group: {
            _id: { skill: "$resultDetails.skill", groupType: "$resultDetails.groupType" },
            totalQuestions: { $sum: 1 },
            correctCount: { $sum: { $cond: [{ $and: [answered, "$resultDetails.isCorrect"] }, 1, 0] } },
            wrongCount: { $sum: { $cond: [{ $and: [answered, { $not: ["$resultDetails.isCorrect"] }] }, 1, 0] } },
            blankCount: { $sum: { $cond: [answered, 0, 1] } },
            recent: { $firstN: { input: { $cond: [{ $and: [answered, "$resultDetails.isCorrect"] }, 1, 0] }, n: 10 } },
          } },
          { $project: { _id: 0, skill: "$_id.skill", groupType: "$_id.groupType",
            totalQuestions: 1, correctCount: 1, wrongCount: 1, blankCount: 1, recent: 1 } },
        ],
        skillAccuracy: [
          practice, { $unwind: "$resultDetails" }, { $match: { "resultDetails.skill": { $in: ["listening", "reading"] } } },
          { $group: { _id: "$resultDetails.skill", total: { $sum: 1 }, correct: { $sum: { $cond: ["$resultDetails.isCorrect", 1, 0] } } } },
        ],
        pacing: [
          { $match: { questionCount: { $gt: 0 }, durationMinutes: { $gt: 0 }, startedAt: { $type: "date" },
            blankCount: { $type: "number" }, wrongCount: { $type: "number" } } },
          { $limit: 30 }, { $project: { startedAt: 1, submittedAt: 1, durationMinutes: 1, questionCount: 1, blankCount: 1, wrongCount: 1 } },
        ],
      } },
    ]),
    WritingReviewModel.aggregate<Pick<IWritingReview, "task1" | "task2" | "errorTags">>([
      { $match: { studentId: id } },
      { $lookup: { from: AttemptModel.collection.name, localField: "attemptId", foreignField: "_id",
        pipeline: [{ $match: match }, { $project: { _id: 1 } }], as: "visibleAttempt" } },
      { $match: { "visibleAttempt.0": { $exists: true } } },
      { $sort: { gradedAt: -1, updatedAt: -1 } }, { $limit: 100 },
      { $project: { task1: 1, task2: 1, errorTags: 1 } },
    ]),
    SpeakingEvaluationModel.find(speakingFilter).sort({ evaluatedAt: -1, _id: -1 }).limit(100).lean(),
    SpeakingEvaluationModel.countDocuments(speakingFilter),
  ]);
  const data = facetRows[0];
  const avgScore = (items: ScoredAttempt[] | undefined, key: ScoreKey) => items?.length
    ? roundIeltsBand(items.reduce((sum, item) => sum + (item.scores[key] ?? 0), 0) / items.length) : null;
  const latestSpeaking = speaking.slice(0, 3);
  const rollingMockBand = {
    listening: avgScore(data?.listening, "listeningBand"), reading: avgScore(data?.reading, "readingBand"),
    writing: avgScore(data?.writing, "writingBand"), overall: avgScore(data?.overall, "overallBand"),
    speaking: latestSpeaking.length ? roundIeltsBand(latestSpeaking.reduce((sum, row) => sum + row.overallBand, 0) / latestSpeaking.length) : null,
    mockAttemptsCount: data?.counts[0]?.count ?? 0,
    windowSizeUsed: Math.max(data?.listening.length ?? 0, data?.reading.length ?? 0, data?.writing.length ?? 0),
  };
  const baseline = data?.baseline[0];
  const baselineBand = baseline ? {
    listening: baseline.scores.listeningBand ?? null, reading: baseline.scores.readingBand ?? null,
    writing: baseline.scores.writingBand ?? null, submittedAt: baseline.submittedAt,
    overall: [baseline.scores.listeningBand, baseline.scores.readingBand, baseline.scores.writingBand].every((value) => value != null)
      ? baseline.scores.overallBand ?? null : null,
  } : null;
  const date = toVnDateKey(new Date());
  const daysToExam = examDate
    ? Math.round((+vnDayStartUtc(toVnDateKey(examDate)) - +vnDayStartUtc(date)) / 86_400_000) : null;
  const gapToTarget = targetBand !== null && rollingMockBand.overall !== null
    ? Math.round((targetBand - rollingMockBand.overall) * 10) / 10 : null;
  const groupTypeMatrix = (data?.mastery ?? []).map(summarizeMastery).sort((a, b) =>
    (a.masteryStatus === "insufficient_data" ? 1 : 0) - (b.masteryStatus === "insufficient_data" ? 1 : 0)
    || a.accuracyPct - b.accuracyPct || b.totalQuestions - a.totalQuestions);
  const summary = data?.summary[0];
  const practiceDays = (data?.practiceDays ?? []).map(({ _id }) => ({ date: _id }));
  const practiceStats = {
    attemptsCount: summary?.attemptsCount ?? 0,
    questionsPracticed: summary?.questionsPracticed ?? 0,
    accuracyPct: summary && summary.points > 0 ? Math.round(summary.raw / summary.points * 100) : null,
    streakDays: calculatePracticeStreaks(practiceDays, date, Boolean).current,
    activeDaysLast7: practiceDays.filter((day) => day.date >= addDays(date, -6) && day.date <= date).length,
  };
  const pacing = (data?.pacing ?? []).map((row) => diagnoseAttemptPacing({
    ...row, durationSeconds: (+row.submittedAt - +row.startedAt) / 1000,
  }));
  const skillAccuracy = (skill: Skill) => {
    const row = data?.skillAccuracy.find((item) => item._id === skill);
    return row?.total ? Math.round(row.correct / row.total * 100) : null;
  };
  return {
    rollingMockBand, baselineBand, examDate: examDate ?? null, daysToExam, gapToTarget,
    targetBand, deltaFromTarget: gapToTarget === null ? null : -gapToTarget || 0,
    practiceStats, weakestGroupType: groupTypeMatrix.find((row) => row.masteryStatus === "bottleneck") ?? null,
    practiceSummary: { ...practiceStats, listeningAccuracyPct: skillAccuracy("listening"), readingAccuracyPct: skillAccuracy("reading") },
    groupTypeMatrix, speakingEvaluationsCount, speakingEvaluations: speaking.map(serializeSpeakingEvaluation),
    writingCriteriaAvg: writingCriteriaAverage(reviews),
    pacingStats: pacing.length ? {
      sampleCount: pacing.length,
      avgSecondsPerQuestion: Math.round(pacing.reduce((sum, point) => sum + point.avgSecondsPerQuestion, 0) / pacing.length),
      avgBlankRatePct: Math.round(pacing.reduce((sum, point) => sum + point.blankRatePct, 0) / pacing.length),
      rushingCount: pacing.filter((point) => point.diagnosis === "rushing_careless").length,
    } : null,
  };
}
