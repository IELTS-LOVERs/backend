import type { SkillType } from "../questions/question.model.js";

export interface ExamAnalyticsSummary {
  id: string;
  title: string;
  status: string;
}

export interface SectionAccuracy {
  skill: SkillType;
  part: number;
  title: string;
  totalQuestions: number;
  answered: number;
  correct: number;
  accuracy: number;
}

export interface HardestQuestion {
  questionId: string;
  prompt: string;
  skill: SkillType;
  part: number;
  answered: number;
  correct: number;
  accuracy: number;
  questionNumber?: number;
  groupType?: string;
  totalSubmitted?: number;
  wrongCount?: number;
  blankCount?: number;
  accuracyPct?: number;
  wrongRatePct?: number;
  blankRatePct?: number;
  acceptedAnswer?: string;
  topWrongAnswer?: { value: string; count: number; pct: number } | null;
  discriminationIndex?: number | null;
  discriminationFlag?: "good" | "moderate" | "poor_review_key" | null;
}

export interface BandDistributionBucket {
  band: number;
  count: number;
}

export interface ExamAnalytics {
  exam: ExamAnalyticsSummary;
  totalAttempts: number;
  averageOverallBand: number | null;
  sections: SectionAccuracy[];
  hardestQuestions: HardestQuestion[];
  bandDistribution: BandDistributionBucket[];
  totalSubmittedAttempts?: number;
  examKind?: "mock" | "practice";
  allQuestionsAnalysis?: HardestQuestion[];
  avgDurationSeconds?: number | null;
  avgBlankRatePct?: number | null;
  practiceDistribution?: Array<{ bucket: string; count: number }>;
  groupTypeBreakdown?: Array<ReturnType<typeof import("./student-intelligence.js").summarizeMastery>>;
}

export interface ClassSkillAverages {
  listening: number | null;
  reading: number | null;
  writing: number | null;
  overall: number | null;
}

export interface ClassStudentRow {
  student: {
    id: string;
    fullName: string;
    email: string;
  };
  attempts: number;
  listening: number | null;
  reading: number | null;
  writing: number | null;
  overall: number | null;
}

export interface ClassAnalytics extends Partial<Awaited<ReturnType<typeof import("./class-intelligence.js").getClassIntelligence>>> {
  class: {
    id: string;
    name: string;
    code: string;
  };
  totalStudents: number;
  classAverages: ClassSkillAverages;
  students: ClassStudentRow[];
}

export interface StudentProgressPoint {
  showScore?: boolean;
  durationSeconds?: number;
  attemptId: string;
  examId: string | null;
  examTitle: string;
  submittedAt: Date | null;
  listening: number | null;
  reading: number | null;
  writing: number | null;
  overall: number | null;
  examKind?: "practice" | "mock";
  scoringMode?: "band" | "raw";
  skills?: string[];
  partLabels?: string[];
  correctCount?: number;
  wrongCount?: number;
  blankCount?: number;
  questionCount?: number;
  rawScore?: number;
  totalPoints?: number;
  percentage?: number;
}

export interface StudentProgressStudent {
  id: string;
  fullName: string;
  email: string;
}

import type { MilestoneKey } from "../users/user.model.js";

export interface StudentMilestoneEntryView {
  milestoneKey: MilestoneKey;
  label: string | null;
  testDate: Date | null;
  listening: number | null;
  reading: number | null;
  writing: number | null;
  speaking: number | null;
  notes: string | null;
}

export interface StudentTrackingSummary {
  phone: string | null;
  parentPhone: string | null;
  classLevelLabel: string | null;
  targetBand: number | null;
  examDate: Date | null;
  daysToExam: number | null;
  isExamWithinTwoMonths: boolean;
  tuitionFee: string | null;
  academicNotes: string | null;
  milestoneTests: StudentMilestoneEntryView[];
}

export interface StudentProgress extends Partial<Awaited<ReturnType<typeof import("./student-intelligence.js").getStudentIntelligence>>> {
  studentId: string;
  student: StudentProgressStudent;
  studentTracking?: StudentTrackingSummary;
  targetBand: number | null;
  latest: ClassSkillAverages;
  deltaFromTarget: number | null;
  points: StudentProgressPoint[];
}
