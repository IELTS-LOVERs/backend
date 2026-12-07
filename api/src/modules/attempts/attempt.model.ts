import mongoose, { type Types } from "mongoose";
import type { ExamKind, ExamPurpose, IBandConversion, RichDocValue } from "../exams/exam.model.js";
import type { SkillType } from "../questions/question.model.js";

const { Schema, model } = mongoose;

export type AttemptStatus = "in_progress" | "submitted" | "expired";

export interface IAttemptAnswer {
  questionId: Types.ObjectId;
  value: string;
  savedAt: Date;
}

/**
 * Snapshot of one graded question at submit time.
 *
 * The exam content can be edited after an attempt is submitted, so results
 * must never be derived from the live exam. `resultDetails` freezes the
 * question prompt, the accepted answers and the student's answer so both the
 * result page and manual Writing grading stay stable.
 */
export interface IAttemptResultDetail {
  questionId: Types.ObjectId;
  questionNumber?: number;
  groupType?: string;
  skill?: SkillType;
  studentAnswer: string | null;
  acceptedAnswers: string[];
  isCorrect: boolean;
  explanation: string | null;
  explanationDoc?: RichDocValue | null;
  prompt?: string;
  promptDoc?: RichDocValue | null;
  instructions?: string;
  instructionsDoc?: RichDocValue | null;
  mediaIds?: Types.ObjectId[];
  /** Maximum points of the question at snapshot time. */
  points?: number;
}

export interface IAttemptScores {
  listeningRaw?: number;
  listeningBand?: number;
  readingRaw?: number;
  readingBand?: number;
  writingTask1Band?: number;
  writingTask2Band?: number;
  writingBand?: number;
  speakingBand?: number;
  overallBand?: number;
}

export const ANTI_CHEAT_REVIEW_STATUSES = [
  "pending", "confirmed_violation", "dismissed_false_positive", "retake_required",
] as const;
export const OUTCOME_EXCLUDED_REVIEW_STATUSES = ["confirmed_violation", "retake_required"] as const;
export type AntiCheatReviewStatus = typeof ANTI_CHEAT_REVIEW_STATUSES[number];
export type RiskTier = "low" | "medium" | "high";
export interface AttemptAntiCheatReview {
  status: AntiCheatReviewStatus;
  riskScore?: number;
  riskTier?: RiskTier;
  reasonTags?: string[];
  riskReasons?: string[];
  riskContributions?: Array<{ code: string; points: number }>;
  clusterCount?: number;
  evaluatedEventCount?: number;
  studentBaselineBand?: number;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  note?: string;
}
export interface WordJump { questionId: Types.ObjectId; wordDelta: number; detectedAt: Date }

export interface IWritingOutlineBodyGroup {
  label: string;
  details: string;
}

export interface IWritingOutlineTask1 {
  diagramAbout?: string;
  overview?: string;
  bodyGroups?: IWritingOutlineBodyGroup[];
}

export interface IWritingOutlinePeelParagraph {
  point?: string;
  explanation?: string;
  example?: string;
  link?: string;
}

export type WritingTask2Organisation =
  | "parallel"
  | "single_point"
  | "counter_argument"
  | "it_depends";

export interface IWritingOutlineTask2 {
  position?: string;
  organisation?: WritingTask2Organisation;
  paragraphs?: IWritingOutlinePeelParagraph[];
}

export interface IWritingOutline {
  questionId: Types.ObjectId;
  task: 1 | 2;
  task1?: IWritingOutlineTask1;
  task2?: IWritingOutlineTask2;
  updatedAt: Date;
}

export interface IWritingTelemetry {
  questionId: Types.ObjectId;
  activeWritingMs: number;
  firstInputAt?: Date;
  lastInputAt?: Date;
  keystrokes?: number;
  blockedPasteCount?: number;
  suspectedInsertCount?: number;
  structuredModeMs?: number;
}

const AntiCheatReviewSchema = new Schema<AttemptAntiCheatReview>({
  status: { type: String, enum: ANTI_CHEAT_REVIEW_STATUSES, required: true, default: "pending" },
  riskScore: { type: Number, min: 0, max: 100 },
  riskTier: { type: String, enum: ["low", "medium", "high"] },
  reasonTags: { type: [String], default: undefined },
  riskReasons: { type: [String], default: undefined },
  riskContributions: {
    type: [new Schema({ code: String, points: Number }, { _id: false })],
    default: undefined,
  },
  clusterCount: Number,
  evaluatedEventCount: Number,
  studentBaselineBand: Number,
  reviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
  reviewedAt: Date,
  note: { type: String, maxlength: 1000 },
}, { _id: false });

export interface IAttempt extends mongoose.Document {
  _id: Types.ObjectId;
  examId: Types.ObjectId;
  studentId: Types.ObjectId;
  assignmentId?: Types.ObjectId;
  startedAt: Date;
  expiresAt: Date;
  submittedAt?: Date;
  isLateSubmission?: boolean;
  status: AttemptStatus;
  isSubmitting?: boolean;
  answers: IAttemptAnswer[];
  scores: IAttemptScores;
  suspicious: boolean;
  antiCheatReview?: AttemptAntiCheatReview;
  sameQuestionWordJumps?: WordJump[];
  questionOrder: string[];
  examKind: ExamKind;
  examPurpose?: ExamPurpose;
  practiceMode?: "free" | "premium";
  isUnlimitedTime?: boolean;
  customDurationMinutes?: number;
  scoringMode?: "band" | "raw";
  bandConversionSnapshot?: IBandConversion;
  skills: SkillType[];
  questionCount: number;
  /** Tổng điểm tối đa của đề tại thời điểm bắt đầu (dùng cho % practice). */
  totalPoints: number;
  correctCount?: number;
  wrongCount?: number;
  blankCount?: number;
  /** Immutable result snapshot written when the attempt is finalized. */
  resultDetails?: IAttemptResultDetail[];
  writingOutlines?: IWritingOutline[];
  writingTelemetry?: IWritingTelemetry[];
  createdAt: Date;
  updatedAt: Date;
}

const AttemptAnswerSchema = new Schema<IAttemptAnswer>(
  {
    questionId: { type: Schema.Types.ObjectId, required: true },
    value: { type: String, default: "" },
    savedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const AttemptResultDetailSchema = new Schema<IAttemptResultDetail>(
  {
    questionId: { type: Schema.Types.ObjectId, required: true },
    questionNumber: { type: Number },
    groupType: { type: String },
    skill: { type: String, enum: ["listening", "reading", "writing", "speaking"] },
    studentAnswer: { type: String, default: null },
    acceptedAnswers: { type: [String], default: [] },
    isCorrect: { type: Boolean, default: false },
    explanation: { type: String, default: null },
    explanationDoc: { type: Schema.Types.Mixed },
    prompt: { type: String },
    promptDoc: { type: Schema.Types.Mixed },
    instructions: { type: String },
    instructionsDoc: { type: Schema.Types.Mixed },
    mediaIds: { type: [Schema.Types.ObjectId], default: undefined },
    points: { type: Number },
  },
  { _id: false }
);

const WritingOutlineBodyGroupSchema = new Schema<IWritingOutlineBodyGroup>(
  {
    label: { type: String, maxlength: 120 },
    details: { type: String, maxlength: 2000 },
  },
  { _id: false }
);

const WritingOutlinePeelParagraphSchema = new Schema<IWritingOutlinePeelParagraph>(
  {
    point: { type: String, maxlength: 2000 },
    explanation: { type: String, maxlength: 2000 },
    example: { type: String, maxlength: 2000 },
    link: { type: String, maxlength: 2000 },
  },
  { _id: false }
);

const WritingOutlineTask1Schema = new Schema<IWritingOutlineTask1>(
  {
    diagramAbout: { type: String, maxlength: 2000 },
    overview: { type: String, maxlength: 2000 },
    bodyGroups: { type: [WritingOutlineBodyGroupSchema], default: undefined },
  },
  { _id: false }
);

const WritingOutlineTask2Schema = new Schema<IWritingOutlineTask2>(
  {
    position: { type: String, maxlength: 2000 },
    organisation: {
      type: String,
      enum: ["parallel", "single_point", "counter_argument", "it_depends"],
    },
    paragraphs: { type: [WritingOutlinePeelParagraphSchema], default: undefined },
  },
  { _id: false }
);

const WritingOutlineSchema = new Schema<IWritingOutline>(
  {
    questionId: { type: Schema.Types.ObjectId, required: true },
    task: { type: Number, enum: [1, 2], required: true },
    task1: { type: WritingOutlineTask1Schema, default: undefined },
    task2: { type: WritingOutlineTask2Schema, default: undefined },
    updatedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: false }
);

const WritingTelemetrySchema = new Schema<IWritingTelemetry>(
  {
    questionId: { type: Schema.Types.ObjectId, required: true },
    activeWritingMs: { type: Number, required: true, min: 0, default: 0 },
    firstInputAt: { type: Date },
    lastInputAt: { type: Date },
    keystrokes: { type: Number, min: 0 },
    blockedPasteCount: { type: Number, min: 0 },
    suspectedInsertCount: { type: Number, min: 0 },
    structuredModeMs: { type: Number, min: 0 },
  },
  { _id: false }
);

const AttemptSchema = new Schema<IAttempt>(
  {
    examId: { type: Schema.Types.ObjectId, ref: "Exam", required: true },
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    assignmentId: { type: Schema.Types.ObjectId, ref: "Assignment" },
    startedAt: { type: Date, required: true, default: Date.now },
    expiresAt: { type: Date, required: true },
    submittedAt: { type: Date },
    isLateSubmission: { type: Boolean },
    status: {
      type: String,
      enum: ["in_progress", "submitted", "expired"],
      default: "in_progress",
    },
    isSubmitting: { type: Boolean, default: false },
    answers: [AttemptAnswerSchema],
    scores: {
      listeningRaw: { type: Number },
      listeningBand: { type: Number },
      readingRaw: { type: Number },
      readingBand: { type: Number },
      writingTask1Band: { type: Number },
      writingTask2Band: { type: Number },
      writingBand: { type: Number },
      speakingBand: { type: Number },
      overallBand: { type: Number },
    },
    suspicious: { type: Boolean, default: false },
    antiCheatReview: AntiCheatReviewSchema,
    sameQuestionWordJumps: { type: [new Schema<WordJump>({
      questionId: Schema.Types.ObjectId, wordDelta: Number, detectedAt: Date,
    }, { _id: false })], default: undefined },
    questionOrder: { type: [String], default: [] },
    examKind: {
      type: String,
      enum: ["practice", "mock"],
      default: "mock",
      required: true,
      index: true,
    },
    examPurpose: {
      type: String,
      enum: ["standard", "placement"],
      default: "standard",
    },
    practiceMode: { type: String, enum: ["free", "premium"] },
    isUnlimitedTime: { type: Boolean, default: false },
    customDurationMinutes: { type: Number },
    // Snapshot để đổi scoringMode trên Exam không làm thay đổi kết quả cũ.
    scoringMode: { type: String, enum: ["band", "raw"] },
    bandConversionSnapshot: { type: Schema.Types.Mixed },
    skills: [{ type: String, enum: ["listening", "reading", "writing", "speaking"] }],
    questionCount: { type: Number, default: 0 },
    totalPoints: { type: Number, default: 0 },
    correctCount: { type: Number },
    wrongCount: { type: Number },
    blankCount: { type: Number },
    resultDetails: { type: [AttemptResultDetailSchema], default: undefined },
    writingOutlines: { type: [WritingOutlineSchema], default: undefined },
    writingTelemetry: { type: [WritingTelemetrySchema], default: undefined },
  },
  { timestamps: true, versionKey: false }
);

AttemptSchema.index({ examId: 1, status: 1 });
AttemptSchema.index({ examId: 1, status: 1, submittedAt: -1 });
AttemptSchema.index({ assignmentId: 1 });
AttemptSchema.index({ status: 1, expiresAt: 1 });
AttemptSchema.index({ studentId: 1, status: 1, submittedAt: -1 });
AttemptSchema.index({ studentId: 1, examKind: 1, status: 1, submittedAt: 1 });
AttemptSchema.index({ suspicious: 1, updatedAt: -1 });
AttemptSchema.index({ "antiCheatReview.status": 1, "antiCheatReview.riskTier": 1, "antiCheatReview.riskScore": -1, submittedAt: -1 });
AttemptSchema.index({ assignmentId: 1, status: 1, submittedAt: -1 });
AttemptSchema.index(
  { studentId: 1, examId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "in_progress" },
    name: "unique_student_exam_in_progress",
  }
);

export const AttemptModel = model<IAttempt>("Attempt", AttemptSchema);
