/** Structural shape used by `countExamPoints` (hydrated or lean documents). */
export interface ExamPointsSource {
  sections?: Array<{
    skill?: string;
    questionGroups?: Array<{
      questions?: Array<{ points?: number }>;
    }>;
  }> | null;
}

/** Returns true for subjectively graded / open-ended IELTS skills (Writing & Speaking). */
export function isOpenEndedSkill(skill?: string | null): boolean {
  return skill === "writing" || skill === "speaking";
}

/** Count total points across all auto-gradable questions (excludes Writing & Speaking). */
export function countExamPoints(exam?: ExamPointsSource | null): number {
  let count = 0;

  for (const section of exam?.sections ?? []) {
    if (isOpenEndedSkill(section.skill)) continue;
    for (const group of section.questionGroups ?? []) {
      for (const question of group.questions ?? []) {
        count += question.points ?? 1;
      }
    }
  }

  return count;
}
