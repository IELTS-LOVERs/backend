import mongoose from "mongoose";
import { roundIeltsBand } from "../../common/utils/ielts-calculator.js";
import { logger } from "../../common/utils/logger.js";
import { AttemptModel, OUTCOME_EXCLUDED_REVIEW_STATUSES, type IAttempt, type RiskTier } from "../attempts/attempt.model.js";
import { ExamEventModel } from "./exam-event.model.js";

type Signal = { type: string; timestamp: Date; metadata?: Record<string, unknown> };
type RiskInput = {
  events: Signal[];
  attempt: {
    skills?: string[];
    startedAt: Date;
    submittedAt?: Date | null;
    durationMinutes: number;
    overallBand?: number | null;
    objectivePercentage?: number | null;
    sameQuestionWordJumps?: ReadonlyArray<{ questionId: unknown; wordDelta: number; detectedAt: Date }>;
  };
  studentRollingBaseline?: number | null;
};

function cluster(events: Signal[]) {
  const clusters: Signal[][] = [];
  for (const event of events) {
    const current = clusters.at(-1);
    if (current && +event.timestamp - +current[0].timestamp <= 5_000) current.push(event);
    else clusters.push([event]);
  }
  return clusters;
}

export function computeAttemptRiskScore({ events, attempt, studentRollingBaseline }: RiskInput) {
  const sorted = [...events].sort((a, b) => +a.timestamp - +b.timestamp);
  const ofType = (type: string) => sorted.filter((event) => event.type === type);
  const focus = cluster(sorted.filter((event) => event.type === "TAB_SWITCH" || event.type === "WINDOW_BLUR"));
  const moderateFocus = focus.filter((group) =>
    group.some((event) => event.type === "TAB_SWITCH" || Number(event.metadata?.durationMs) >= 5_000)
  ).length;
  const interruptions = ofType("INTERRUPTION");
  const reloads = ofType("RELOAD").filter((reload) => !interruptions.some(
    (interruption) => Math.abs(+interruption.timestamp - +reload.timestamp) <= 30_000
  )).length;
  const pastes = ofType("PASTE");
  const copies = ofType("COPY").length;
  const fullscreens = ofType("FULLSCREEN_EXIT").length;
  const heavyPastes = pastes.filter((event) => {
    const questionId = event.metadata?.questionId;
    const nearbyJump = questionId && attempt.sameQuestionWordJumps?.some((jump) =>
      String(jump.questionId) === String(questionId) && jump.wordDelta >= 25
      && Math.abs(+jump.detectedAt - +event.timestamp) <= 15_000
    );
    return event.metadata?.skill === "writing" || attempt.skills?.includes("writing")
      || Number(event.metadata?.pastedLength) >= 80 || nearbyJump;
  }).length;
  const signalPoints = [
    { code: "PASTE_CONTENT", points: Math.min(70, heavyPastes * 35 + (pastes.length - heavyPastes) * 25) },
    { code: "COPY_CONTENT", points: Math.min(45, copies * 15) },
    { code: "FOCUS_LOSS_CLUSTERS", points: Math.min(40, moderateFocus * 8) },
    { code: "REPEATED_FULLSCREEN_EXIT", points: Math.min(36, Math.max(0, fullscreens - 1) * 12) },
    { code: "RELOAD", points: Math.min(6, reloads * 2) },
    { code: "LOW_CONTEXT_ACTIVITY", points: Math.min(10, focus.length - moderateFocus + cluster(ofType("CONTEXT_MENU")).length + ofType("CUT").length) },
  ];
  const base = signalPoints.reduce((sum, signal) => sum + signal.points, 0);
  const scoreSpike = studentRollingBaseline != null && attempt.overallBand != null
    && attempt.overallBand - studentRollingBaseline >= 1.5;
  const expected = Math.max(60, attempt.durationMinutes * 60);
  const duration = attempt.submittedAt ? Math.max(0, (+attempt.submittedAt - +attempt.startedAt) / 1000) : null;
  const fastHigh = duration !== null && duration < expected * 0.4
    && ((attempt.overallBand ?? 0) >= 7 || (attempt.objectivePercentage ?? 0) >= 80);
  const triggered = pastes.length > 0 || copies > 0 || moderateFocus > 0 || fullscreens >= 2;
  const crossSignal = triggered && (scoreSpike || fastHigh) ? Math.max(20, Math.round(base / 2)) : 0;
  const riskScore = Math.min(100, base + crossSignal);
  let remaining = riskScore;
  const riskContributions = [...signalPoints, { code: "CROSS_SIGNAL", points: crossSignal }]
    .flatMap(({ code, points }) => {
      const counted = Math.min(points, remaining);
      remaining -= counted;
      return counted > 0 ? [{ code, points: counted }] : [];
    });
  const riskTier: RiskTier = riskScore >= 70 ? "high" : riskScore >= 30 ? "medium" : "low";
  const reasons = [
    ...(heavyPastes ? [["PASTE_WRITING_OR_LARGE", `Dán văn bản dài hoặc Writing (${heavyPastes} lần)`]] :
      pastes.length ? [["PASTE_OBJECTIVE", `Dán nội dung (${pastes.length} lần)`]] : []),
    ...(copies ? [["COPY_CONTENT", `Sao chép nội dung (${copies} lần)`]] : []),
    ...(triggered && scoreSpike ? [["SCORE_SPIKE", "Tăng từ 1,5 Band so với phong độ gần đây"]] : []),
    ...(triggered && fastHigh ? [["FAST_HIGH_SCORE", "Điểm cao với thời lượng làm bài ngắn"]] : []),
    ...(moderateFocus ? [["FOCUS_LOSS_CLUSTERS", `Rời tab hoặc mất tiêu điểm (${moderateFocus} cụm)`]] : []),
    ...(fullscreens >= 2 ? [["REPEATED_FULLSCREEN_EXIT", `Thoát toàn màn hình (${fullscreens} lần)`]] : []),
  ];
  return {
    riskScore, riskTier, riskContributions, suspicious: riskScore >= 30,
    reasonTags: reasons.map(([tag]) => tag), riskReasons: reasons.map(([, label]) => label),
    clusterCount: focus.length,
    breakdown: { clusterCount: focus.length, interruptionCount: interruptions.length },
  };
}

export async function refreshAttemptRiskScore(attempt: IAttempt, durationMinutes: number): Promise<boolean | undefined> {
  if (mongoose.connection.readyState !== 1 || attempt.examKind === "practice") return;
  try {
    const events = await ExamEventModel.find({ attemptId: attempt._id }).select("type timestamp metadata").lean();
    if (events.length === 0) return;
    const overallBand = attempt.scoringMode === "raw" ? null : attempt.scores.overallBand;
    const previousFilter: Record<string, unknown> = {
      studentId: attempt.studentId, submittedAt: { $lt: attempt.startedAt },
      status: { $in: ["submitted", "expired"] }, examKind: { $ne: "practice" }, scoringMode: { $ne: "raw" },
      "scores.overallBand": { $type: "number" },
      "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
    };
    const previous = typeof overallBand === "number" ? await AttemptModel.find(previousFilter)
      .select("scores.overallBand").sort({ submittedAt: -1, _id: -1 }).limit(3).lean() : [];
    const studentRollingBaseline = previous.length ? roundIeltsBand(previous.reduce(
      (sum, row) => sum + (row.scores.overallBand ?? 0), 0
    ) / previous.length) : undefined;
    const { riskScore, riskTier, suspicious, reasonTags, riskReasons, riskContributions, clusterCount } = computeAttemptRiskScore({
      events, studentRollingBaseline,
      attempt: {
        ...attempt.toObject(), durationMinutes, overallBand,
        objectivePercentage: attempt.totalPoints > 0 ?
          ((attempt.scores.listeningRaw ?? 0) + (attempt.scores.readingRaw ?? 0)) / attempt.totalPoints * 100 : null,
      },
    });
    await AttemptModel.updateOne({
      _id: attempt._id, status: attempt.status,
      $or: [
        { "antiCheatReview.evaluatedEventCount": { $exists: false } },
        { "antiCheatReview.evaluatedEventCount": { $lte: events.length } },
      ],
    }, [{
      $set: {
        suspicious,
        antiCheatReview: {
          $mergeObjects: [{ status: "pending" }, "$antiCheatReview",
            { $literal: { riskScore, riskTier, reasonTags, riskReasons, riskContributions, clusterCount,
              evaluatedEventCount: events.length,
              ...(studentRollingBaseline !== undefined ? { studentBaselineBand: studentRollingBaseline } : {}),
            } }],
        },
      },
    }], { updatePipeline: true, timestamps: false });
    return suspicious;
  } catch (error) {
    logger.warn("attempt.risk_update_failed", { attemptId: attempt._id.toString(), message: String(error) });
  }
}
