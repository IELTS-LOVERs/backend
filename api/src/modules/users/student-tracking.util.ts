import { toVnDateKey, vnDayStartUtc } from "../practice/vn-date.util.js";

const DAY_MS = 86_400_000;
export const UPCOMING_EXAM_ALERT_DAYS = 60;

export interface ExamDeadlineMeta {
  daysToExam: number | null;
  isExamWithinTwoMonths: boolean;
}

/**
 * Computes day delta (Vietnam timezone calendar days) to a student's `examDate`
 * and flags students within the 2-month (0..60 days) upcoming exam window.
 */
export function computeExamDeadlineMeta(
  examDate?: Date | string | null,
  now = new Date()
): ExamDeadlineMeta {
  if (!examDate) {
    return { daysToExam: null, isExamWithinTwoMonths: false };
  }
  const parsed = examDate instanceof Date ? examDate : new Date(examDate);
  if (Number.isNaN(parsed.getTime())) {
    return { daysToExam: null, isExamWithinTwoMonths: false };
  }

  const examDayUtc = vnDayStartUtc(toVnDateKey(parsed));
  const todayUtc = vnDayStartUtc(toVnDateKey(now));
  const daysToExam = Math.round((examDayUtc.getTime() - todayUtc.getTime()) / DAY_MS);

  return {
    daysToExam,
    isExamWithinTwoMonths: daysToExam >= 0 && daysToExam <= UPCOMING_EXAM_ALERT_DAYS,
  };
}
