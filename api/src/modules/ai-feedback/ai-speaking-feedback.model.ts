import mongoose, { type Types } from "mongoose";
import type { StructuredAudioIssue } from "../ai-gateway/prompt-registry.js";
import type { TranscriptSegment } from "../ai-gateway/stt.adapter.js";
import type { FluencyMetrics } from "./fluency-metrics.js";

const { Schema, model } = mongoose;

export const AI_SPEAKING_FEEDBACK_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
] as const;
export type AiSpeakingFeedbackStatus = (typeof AI_SPEAKING_FEEDBACK_STATUSES)[number];

export const AI_SPEAKING_ISSUE_CATEGORIES = [
  "grammar",
  "vocabulary",
  "coherence",
  "relevance",
] as const;
export type AiSpeakingIssueCategory = (typeof AI_SPEAKING_ISSUE_CATEGORIES)[number];

export interface IAiSpeakingQuestionIssue {
  quote: string;
  category: AiSpeakingIssueCategory;
  explanationVi: string;
  better: string;
}

export interface IAiSpeakingUpgradedVocabulary {
  word: string;
  ipa?: string;
  meaningVi: string;
}

export interface IAiSpeakingProsody {
  pronunciationBand?: number;
  intonationVi: string;
  stressVi: string;
  endingSoundsVi: string;
  rhythmVi: string;
  overallPronunciationVi?: string;
  audioIssues: Array<StructuredAudioIssue | string>;
}

export interface IAiSpeakingQuestionFeedback {
  questionId: Types.ObjectId;
  recordingId: Types.ObjectId;
  part?: 1 | 2 | 3;
  transcript: {
    text: string;
    segments: TranscriptSegment[];
    hasNativeTimestamps: boolean;
  };
  metrics: FluencyMetrics;
  prosody: IAiSpeakingProsody;
  strengths: string[];
  issues: IAiSpeakingQuestionIssue[];
  improvedAnswer: string;
  improvedVocab?: string;
  improvedIdea?: string;
  upgradedVocabulary: IAiSpeakingUpgradedVocabulary[];
}

export interface IAiSpeakingCriteria {
  fc: number;
  lr: number;
  gra: number;
  p: number;
}

export interface IAiSpeakingCriteriaComments {
  fc: string;
  lr: string;
  gra: string;
  p: string;
}

export interface IAiSpeakingUsage {
  inputTokens: number;
  outputTokens: number;
  audioSeconds: number;
  costUsd: number;
}

export interface IAiSpeakingFeedback {
  _id: Types.ObjectId;
  attemptId: Types.ObjectId;
  studentId: Types.ObjectId;
  examId: Types.ObjectId;
  requestedBy: Types.ObjectId;
  status: AiSpeakingFeedbackStatus;
  promptVersion: string;
  guidelineVersion?: number;
  model?: string;
  audioModel?: string;
  sttModel?: string;
  perQuestion: IAiSpeakingQuestionFeedback[];
  criteria?: IAiSpeakingCriteria;
  criteriaComments?: IAiSpeakingCriteriaComments;
  overallBand?: number;
  overallCommentVi?: string;
  usage?: IAiSpeakingUsage;
  runCount: number;
  jobId?: Types.ObjectId;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

const halfBandValidator = {
  validator: (value: number) => Number.isInteger(value * 2),
  message: "Band điểm phải theo bước 0.5.",
};

const optionalBandField = {
  type: Number,
  min: 0,
  max: 9,
  validate: halfBandValidator,
};

const requiredBandField = {
  ...optionalBandField,
  required: true,
};

const TranscriptSegmentSchema = new Schema<TranscriptSegment>(
  {
    start: { type: Number, required: true, min: 0 },
    end: { type: Number, required: true, min: 0 },
    text: { type: String, required: true },
  },
  { _id: false }
);

const LongPauseSchema = new Schema(
  {
    start: { type: Number, required: true, min: 0 },
    end: { type: Number, required: true, min: 0 },
    durationSec: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const FluencyMetricsSchema = new Schema<FluencyMetrics>(
  {
    wpm: { type: Number, required: true, min: 0 },
    speakingSec: { type: Number, required: true, min: 0 },
    wordCount: { type: Number, required: true, min: 0 },
    longPauses: { type: [LongPauseSchema], default: [] },
    fillers: {
      total: { type: Number, required: true, min: 0 },
      byWord: { type: Schema.Types.Mixed, default: {} },
    },
    fillersPerMinute: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const SpeakingProsodySchema = new Schema<IAiSpeakingProsody>(
  {
    pronunciationBand: optionalBandField,
    intonationVi: { type: String, required: true },
    stressVi: { type: String, required: true },
    endingSoundsVi: { type: String, required: true },
    rhythmVi: { type: String, required: true },
    overallPronunciationVi: { type: String },
    audioIssues: { type: [Schema.Types.Mixed], default: [] },
  },
  { _id: false }
);

const SpeakingQuestionIssueSchema = new Schema<IAiSpeakingQuestionIssue>(
  {
    quote: { type: String, required: true, maxlength: 300 },
    category: {
      type: String,
      enum: AI_SPEAKING_ISSUE_CATEGORIES,
      required: true,
    },
    explanationVi: { type: String, required: true, maxlength: 500 },
    better: { type: String, required: true, maxlength: 400 },
  },
  { _id: false }
);

const UpgradedVocabularySchema = new Schema<IAiSpeakingUpgradedVocabulary>(
  {
    word: { type: String, required: true, maxlength: 80 },
    ipa: { type: String, maxlength: 80 },
    meaningVi: { type: String, required: true, maxlength: 200 },
  },
  { _id: false }
);

const SpeakingQuestionFeedbackSchema = new Schema<IAiSpeakingQuestionFeedback>(
  {
    questionId: { type: Schema.Types.ObjectId, required: true },
    recordingId: { type: Schema.Types.ObjectId, ref: "SpeakingRecording", required: true },
    part: { type: Number, enum: [1, 2, 3] },
    transcript: {
      text: { type: String, required: true },
      segments: { type: [TranscriptSegmentSchema], default: [] },
      hasNativeTimestamps: { type: Boolean, required: true },
    },
    metrics: { type: FluencyMetricsSchema, required: true },
    prosody: { type: SpeakingProsodySchema, required: true },
    strengths: { type: [String], default: [] },
    issues: { type: [SpeakingQuestionIssueSchema], default: [] },
    improvedAnswer: { type: String, required: true, maxlength: 800 },
    improvedVocab: { type: String, maxlength: 800 },
    improvedIdea: { type: String, maxlength: 800 },
    upgradedVocabulary: { type: [UpgradedVocabularySchema], default: [] },
  },
  { _id: false }
);

const AiSpeakingCriteriaSchema = new Schema<IAiSpeakingCriteria>(
  {
    fc: requiredBandField,
    lr: requiredBandField,
    gra: requiredBandField,
    p: requiredBandField,
  },
  { _id: false }
);

const AiSpeakingCriteriaCommentsSchema = new Schema<IAiSpeakingCriteriaComments>(
  {
    fc: { type: String, required: true, maxlength: 800 },
    lr: { type: String, required: true, maxlength: 800 },
    gra: { type: String, required: true, maxlength: 800 },
    p: { type: String, required: true, maxlength: 800 },
  },
  { _id: false }
);

const AiSpeakingUsageSchema = new Schema<IAiSpeakingUsage>(
  {
    inputTokens: { type: Number, required: true, min: 0 },
    outputTokens: { type: Number, required: true, min: 0 },
    audioSeconds: { type: Number, required: true, min: 0 },
    costUsd: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const AiSpeakingFeedbackSchema = new Schema<IAiSpeakingFeedback>(
  {
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    examId: { type: Schema.Types.ObjectId, ref: "Exam", required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: {
      type: String,
      enum: AI_SPEAKING_FEEDBACK_STATUSES,
      required: true,
      default: "queued",
    },
    promptVersion: { type: String, required: true, default: "speaking.feedback.v2" },
    guidelineVersion: { type: Number, min: 1 },
    model: { type: String, trim: true, maxlength: 200 },
    audioModel: { type: String, trim: true, maxlength: 200 },
    sttModel: { type: String, trim: true, maxlength: 200 },
    perQuestion: { type: [SpeakingQuestionFeedbackSchema], default: [] },
    criteria: { type: AiSpeakingCriteriaSchema, default: undefined },
    criteriaComments: { type: AiSpeakingCriteriaCommentsSchema, default: undefined },
    overallBand: optionalBandField,
    overallCommentVi: { type: String, maxlength: 1500 },
    usage: { type: AiSpeakingUsageSchema, default: undefined },
    runCount: { type: Number, required: true, default: 1, min: 1 },
    jobId: { type: Schema.Types.ObjectId, ref: "AiJob" },
    errorMessage: { type: String, maxlength: 1000 },
  },
  { timestamps: true, versionKey: false }
);

AiSpeakingFeedbackSchema.index({ attemptId: 1 }, { unique: true });
AiSpeakingFeedbackSchema.index({ studentId: 1, createdAt: -1 });
AiSpeakingFeedbackSchema.index({ jobId: 1 }, { sparse: true });

export const AiSpeakingFeedbackModel = model<IAiSpeakingFeedback>(
  "AiSpeakingFeedback",
  AiSpeakingFeedbackSchema
);
