import type { Types } from "mongoose";
import type { LessonStepKey } from "../../common/utils/lesson-steps.util.js";
import type { MediaType } from "../media/media.model.js";
import type { SkillType, QuestionGroupType } from "../questions/question.model.js";
import type {
  ExamKind,
  ExamPurpose,
  ILessonContent,
  IPracticeFlow,
  IQuestionGroup,
  IExamPostSubmissionResources,
  IWritingDiscipline,
  RichDocValue,
} from "../exams/exam.model.js";
import type { SerializedSpeakingSupport } from "../exams/exam.mapper.js";
import type { SerializedPostSubmissionResources } from "../exams/exam.types.js";
import type {
  AttemptStatus,
  IAttemptResultDetail,
  IAttemptScores,
  WritingTask2Organisation,
} from "./attempt.model.js";

export interface CandidateMediaItem {
  id: string;
  url: string;
  type: MediaType;
  originalName: string;
}

export interface CandidateQuestionItem {
  id: string;
  questionNumber: number;
  prompt: string;
  promptDoc?: RichDocValue | null;
  points: number;
  mediaIds: string[];
  media: CandidateMediaItem[];
  speakingSupport?: SerializedSpeakingSupport;
}

export interface CandidateQuestionGroup {
  id: string;
  groupType: QuestionGroupType;
  instructions: string;
  instructionsDoc?: RichDocValue | null;
  config: Record<string, unknown>;
  /** Resolved group-level image (config.imageMediaId) with a presigned URL. */
  media: CandidateMediaItem[];
  questions: CandidateQuestionItem[];
}

export interface CandidateExamSection {
  id: string;
  skill: SkillType;
  part: number;
  title: string;
  instructions: string | null;
  instructionsDoc?: RichDocValue | null;
  passageText: string | null;
  passageDoc?: RichDocValue | null;
  transcript: string | null;
  audioIntroEndSeconds?: number;
  mediaIds: string[];
  media: CandidateMediaItem[];
  questionGroups: CandidateQuestionGroup[];
}

export interface SerializedWritingCollocation {
  id: string;
  _id?: string;
  phrase: string;
  meaningVi?: string;
  example?: string;
  topic?: string;
}

export interface SerializedWritingSupport {
  collocations: SerializedWritingCollocation[];
  outlineTips?: {
    task1?: string[];
    task2?: string[];
  };
}

export interface WritingOutlineDto {
  questionId: string;
  task: 1 | 2;
  task1?: {
    diagramAbout?: string;
    overview?: string;
    bodyGroups?: Array<{ label: string; details: string }>;
  };
  task2?: {
    position?: string;
    organisation?: WritingTask2Organisation;
    paragraphs?: Array<{
      point?: string;
      explanation?: string;
      example?: string;
      link?: string;
    }>;
  };
  updatedAt: Date;
}

export interface WritingTelemetryDto {
  questionId: string;
  activeWritingMs: number;
  firstInputAt?: Date;
  lastInputAt?: Date;
  keystrokes?: number;
  blockedPasteCount?: number;
  suspectedInsertCount?: number;
  structuredModeMs?: number;
}

export interface UpsertWritingOutlineResult {
  outline: WritingOutlineDto;
}

export interface CandidateExam {
  id: string;
  title: string;
  kind: ExamKind;
  scoringMode?: "band" | "raw";
  disableTextSelection?: boolean;
  listeningIntroEndSeconds?: number;
  listeningAudio?: CandidateMediaItem | null;
  writingDiscipline?: IWritingDiscipline;
  writingSupport?: SerializedWritingSupport;
  richMedia?: Record<string, string>;
  sections: CandidateExamSection[];
}

export interface AttemptReviewResult {
  attemptId: string;
  status: AttemptStatus;
  showScore: boolean;
  practiceMode?: "free" | "premium";
  resourcesLocked?: boolean;
  exam: CandidateExam;
  richMedia?: Record<string, string>;
  answers: RecoveryAnswer[];
}

export interface StartAttemptResult {
  attemptId: string;
  examId: string;
  startedAt: Date;
  expiresAt: Date;
  remainingSeconds: number;
  isUnlimitedTime?: boolean;
  customDurationMinutes?: number;
  status: AttemptStatus;
  exam: CandidateExam;
  /** Current content revision of the exam (see `Exam.contentRevision`). */
  revision: number;
}

export interface RecoveryAnswer {
  questionId: string;
  value: string;
}

export interface AttemptRecoveryResult {
  attemptId: string;
  status: AttemptStatus;
  startedAt?: Date;
  remainingSeconds: number;
  isUnlimitedTime?: boolean;
  customDurationMinutes?: number;
  answers: RecoveryAnswer[];
  writingOutlines?: WritingOutlineDto[];
  exam: CandidateExam;
  /** Current content revision of the exam (see `Exam.contentRevision`). */
  revision: number;
}

export interface AttemptRevisionResult {
  revision: number;
  status: AttemptStatus;
  remainingSeconds: number;
  isUnlimitedTime?: boolean;
}

export interface AttemptExamResult {
  exam: CandidateExam;
  writingOutlines?: WritingOutlineDto[];
  revision: number;
  remainingSeconds: number;
  isUnlimitedTime?: boolean;
  updatedAt: Date;
}

export interface AutosaveResult {
  savedCount: number;
  serverRemainingSeconds: number;
  isUnlimitedTime?: boolean;
}

export interface SubmitAttemptResult {
  showScore?: boolean;
  isLateSubmission?: boolean;
  attemptId: string;
  status: AttemptStatus;
  submittedAt: Date;
  scores: IAttemptScores;
  message?: string;
}

export interface ResultQuestionDetail {
  questionId: string;
  questionNumber?: number;
  groupType?: string;
  skill?: SkillType;
  studentAnswer: string | null;
  acceptedAnswers: string[];
  isCorrect: boolean;
  explanation: string | null;
  explanationDoc?: RichDocValue | null;
  /** Maximum points of the question at snapshot time. */
  points?: number;
  /** Question prompt frozen at submit time (survives later exam edits). */
  prompt?: string;
}

export interface Task1CriteriaComments {
  ta?: string;
  cc?: string;
  lr?: string;
  gra?: string;
}

export interface Task2CriteriaComments {
  tr?: string;
  cc?: string;
  lr?: string;
  gra?: string;
}

export interface AttemptWritingReview {
  id: string;
  attemptId: string;
  task1?: {
    score: number;
    comment: string | null;
    criteria?: { ta: number; cc: number; lr: number; gra: number };
    criteriaComments?: Task1CriteriaComments;
  };
  task2?: {
    score: number;
    comment: string | null;
    criteria?: { tr: number; cc: number; lr: number; gra: number };
    criteriaComments?: Task2CriteriaComments;
  };
  overallWritingScore: number;
  errorTags?: string[];
  generalFeedback: string | null;
  teacherId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AttemptSpeakingEvaluation {
  id: string;
  studentId: string;
  classId: string | null;
  teacherId: string;
  attemptId?: string | null;
  examId?: string | null;
  source?: "class_session" | "attempt";
  countsTowardBand?: boolean;
  evaluatedAt: Date;
  sessionLabel?: string;
  topic?: string;
  criteria?: { fc: number; lr: number; gra: number; p: number };
  overallBand: number;
  notes?: string;
  nextFocus?: string;
  audioMediaId?: string;
  perQuestion?: Array<{
    questionId: string;
    note?: string;
    markers?: Array<{ atSec: number; note: string }>;
  }>;
}

export interface AttemptResult {
  nextHalfBandGaps?: Array<NonNullable<ReturnType<typeof import("./attempt-diagnostics.js").computeNextHalfBandGap>>>;
  sectionBreakdown?: Array<{
    skill: "listening" | "reading"; part: number; title: string;
    total: number; correct: number; wrong: number; blank: number; accuracyPct: number;
  }>;
  pacingDiagnosis?: ReturnType<typeof import("./attempt-diagnostics.js").diagnoseAttemptPacing>;
  attemptId: string;
  examId: string;
  examTitle?: string;
  examDurationMinutes?: number;
  studentName?: string;
  studentEmail?: string;
  status: AttemptStatus;
  showScore: boolean;
  startedAt?: Date;
  submittedAt?: Date;
  durationSeconds?: number;
  scores: IAttemptScores;
  writingReview: AttemptWritingReview | null;
  speakingEvaluation?: AttemptSpeakingEvaluation | null;
  details: ResultQuestionDetail[];
  postSubmissionResources?: SerializedPostSubmissionResources | null;
  postLessonSteps?: LessonStepKey[];
  richMedia?: Record<string, string>;
  examKind?: ExamKind;
  examPurpose?: ExamPurpose;
  scoreMode?: "band" | "raw";
  practiceMode?: "free" | "premium";
  resourcesLocked?: boolean;
  questionCount?: number;
  totalPoints?: number;
  rawScore?: number;
  percentage?: number;
  correctCount?: number;
  wrongCount?: number;
  blankCount?: number;
  assignmentId?: string | null;
  maxAttempts?: number | null;
  attemptsUsed?: number;
  canRetake?: boolean;
  gradingRequests?: Array<{
    id: string;
    skill: "writing" | "speaking";
    status: string;
    createdAt: Date;
    completedAt?: Date | null;
  }>;
}

export interface RawPopulatedSection {
  _id?: Types.ObjectId;
  skill: SkillType;
  part: number;
  title: string;
  instructions?: string;
  instructionsDoc?: RichDocValue;
  passageText?: string;
  passageDoc?: RichDocValue;
  transcript?: string;
  audioIntroEndSeconds?: number;
  mediaIds?: unknown[];
  questionGroups?: IQuestionGroup[];
}

export interface RawExamObject {
  _id: Types.ObjectId;
  title: string;
  kind?: ExamKind;
  practiceFlow?: IPracticeFlow;
  writingDiscipline?: IWritingDiscipline;
  lessonContent?: ILessonContent;
  listeningAudioMediaId?: unknown;
  postSubmissionResources?: IExamPostSubmissionResources;
  sections?: RawPopulatedSection[];
}

export interface GradableGroupQuestion {
  _id: Types.ObjectId;
  questionNumber: number;
  acceptedAnswers: string[];
  points: number;
  groupConfig: Record<string, unknown>;
  groupType: QuestionGroupType;
  /** Owning group id — needed to grade multi-answer groups as a set. */
  groupId?: string;
}

export interface ExamQuestionBuckets {
  hasListening: boolean;
  hasReading: boolean;
  hasWriting: boolean;
  hasSpeaking: boolean;
  listeningGrouped: GradableGroupQuestion[];
  readingGrouped: GradableGroupQuestion[];
}

export interface GradeBreakdown {
  rawScore: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
}

export interface BuiltResultSnapshot {
  details: IAttemptResultDetail[];
  questionCount: number;
  totalPoints: number;
}

export interface SubmissionListItem {
  attemptId: string;
  studentId: string;
  studentName: string;
  studentEmail: string | null;
  examId: string;
  examTitle: string;
  examKind: ExamKind;
  examPurpose?: ExamPurpose;
  scoringMode: "band" | "raw";
  practiceMode?: "free" | "premium";
  skills: string[];
  partLabels: string[];
  startedAt: Date;
  submittedAt: Date | null;
  durationSeconds: number | null;
  overallBand: number | null;
  listeningBand: number | null;
  readingBand: number | null;
  writingBand: number | null;
  speakingBand?: number | null;
  rawScore?: number;
  totalPoints?: number;
  correctCount?: number;
  wrongCount?: number;
  blankCount?: number;
  questionCount?: number;
  percentage?: number;
  suspicious: boolean;
  writingGraded: boolean;
  speakingGraded?: boolean;
}

export interface SubmissionListResult {
  items: SubmissionListItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface MyAttemptExamSummary {
  id: string;
  title: string;
  durationMinutes: number;
  skills: string[];
  kind?: ExamKind;
}

export interface MyAttemptItem {
  showScore?: boolean;
  durationSeconds?: number;
  isLateSubmission?: boolean;
  id: string;
  exam: MyAttemptExamSummary | null;
  assignmentId: string | null;
  startedAt: Date;
  expiresAt: Date;
  submittedAt: Date | null;
  isUnlimitedTime?: boolean;
  customDurationMinutes?: number;
  status: AttemptStatus;
  scores: IAttemptScores;
  suspicious: boolean;
  examKind?: ExamKind;
  examPurpose?: ExamPurpose;
  scoringMode?: "band" | "raw";
  totalPoints?: number;
  rawScore?: number;
  percentage?: number;
  correctCount?: number;
  wrongCount?: number;
  blankCount?: number;
}

export interface MyAttemptsResult {
  items: MyAttemptItem[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}
