import { resolveBandScore } from "../../common/utils/band-conversion.js";
import type { IBandConversion } from "../exams/exam.model.js";

export function computeNextHalfBandGap(params: {
  skill: "listening" | "reading";
  currentCorrect: number;
  questionCount: number;
  currentBand: number;
  bandConversion?: IBandConversion | null;
}) {
  const { skill, currentCorrect, questionCount, currentBand, bandConversion } = params;
  if (currentBand >= 9 || questionCount <= 0) return null;
  const customThresholds = skill === "listening"
    ? bandConversion?.listeningThresholds : bandConversion?.readingThresholds;
  if (questionCount !== 40 && !(bandConversion?.mode === "custom" && customThresholds?.length)) return null;
  const floor = Math.floor(currentCorrect);
  for (let raw = floor + 1; raw <= Math.min(40, questionCount); raw += 1) {
    const nextBand = resolveBandScore(raw, skill, bandConversion);
    if (nextBand > currentBand) {
      return { skill, currentCorrect, questionCount, currentBand, nextBand, questionsNeeded: raw - floor,
        isNormalizedFromNon40: false };
    }
  }
  return null;
}

export function diagnoseAttemptPacing(params: {
  durationSeconds: number;
  durationMinutes: number;
  questionCount: number;
  blankCount: number;
  wrongCount: number;
}) {
  const { durationMinutes, questionCount, blankCount, wrongCount } = params;
  const durationSeconds = Math.max(0, Math.min(params.durationSeconds, durationMinutes * 60 + 120));
  const blankRatePct = Math.round(blankCount / Math.max(1, questionCount) * 100);
  const wrongRatePct = Math.round(wrongCount / Math.max(1, questionCount) * 100);
  const avgSecondsPerQuestion = Math.round(durationSeconds / Math.max(1, questionCount - blankCount));
  const diagnosis = blankRatePct >= 15 || blankCount >= 3 ? "time_management"
    : durationMinutes > 0 && durationSeconds < durationMinutes * 36 && wrongRatePct >= 25
      ? "rushing_careless" : "balanced";
  return { durationSeconds, blankRatePct, avgSecondsPerQuestion, diagnosis } as const;
}
