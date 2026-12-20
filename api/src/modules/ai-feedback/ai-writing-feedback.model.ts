import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export const AI_WRITING_FEEDBACK_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
] as const;
export type AiWritingFeedbackStatus = (typeof AI_WRITING_FEEDBACK_STATUSES)[number];

export const AI_WRITING_ERROR_CATEGORIES = [
  "grammar",
  "vocabulary",
  "collocation",
  "spelling",
  "punctuation",
  "cohesion",
  "task_response",
  "register",
] as const;
export type AiWritingErrorCategory = (typeof AI_WRITING_ERROR_CATEGORIES)[number];

export const AI_WRITING_ERROR_SEVERITIES = ["minor", "major"] as const;
export type AiWritingErrorSeverity = (typeof AI_WRITING_ERROR_SEVERITIES)[number];

export interface IAiWritingTaskCriteria {
  ta?: number;
  tr?: number;
  cc: number;
  lr: number;
  gra: number;
}

export interface IAiWritingTaskCriteriaComments {
  ta?: string;
  tr?: string;
  cc: string;
  lr: string;
  gra: string;
}

export interface IAiWritingErrorItem {
  quote: string;
  category: AiWritingErrorCategory;
  severity: AiWritingErrorSeverity;
  explanationVi: string;
  correction: string;
  start: number | null;
  end: number | null;
  unlocated?: boolean;
}

export interface IAiWritingBandUpRewrite {
  quote: string;
  rewrite: string;
  targetBand: number;
  rationaleVi: string;
  start: number | null;
  end: number | null;
}

export interface IAiWritingTaskFeedback {
  task: 1 | 2;
  questionId: Types.ObjectId;
  criteria: IAiWritingTaskCriteria;
  criteriaComments: IAiWritingTaskCriteriaComments;
  taskBand: number;
  strengths: string[];
  priorities: string[];
  errors: IAiWritingErrorItem[];
  bandUpRewrites: IAiWritingBandUpRewrite[];
  overallCommentVi: string;
  wordCount: number;
}

export interface IAiWritingUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface IAiWritingFeedback {
  _id: Types.ObjectId;
  attemptId: Types.ObjectId;
  studentId: Types.ObjectId;
  requestedBy: Types.ObjectId;
  status: AiWritingFeedbackStatus;
  tasks: IAiWritingTaskFeedback[];
  overallWritingScore?: number;
  model?: string;
  promptVersion?: number;
  guidelineVersion?: number;
  usage?: IAiWritingUsage;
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

const AiWritingCriteriaSchema = new Schema<IAiWritingTaskCriteria>(
  {
    ta: optionalBandField,
    tr: optionalBandField,
    cc: requiredBandField,
    lr: requiredBandField,
    gra: requiredBandField,
  },
  { _id: false }
);

const AiWritingCriteriaCommentsSchema = new Schema<IAiWritingTaskCriteriaComments>(
  {
    ta: { type: String, maxlength: 800 },
    tr: { type: String, maxlength: 800 },
    cc: { type: String, required: true, maxlength: 800 },
    lr: { type: String, required: true, maxlength: 800 },
    gra: { type: String, required: true, maxlength: 800 },
  },
  { _id: false }
);

const AiWritingErrorSchema = new Schema<IAiWritingErrorItem>(
  {
    quote: { type: String, required: true, maxlength: 300 },
    category: {
      type: String,
      enum: AI_WRITING_ERROR_CATEGORIES,
      required: true,
    },
    severity: {
      type: String,
      enum: AI_WRITING_ERROR_SEVERITIES,
      required: true,
    },
    explanationVi: { type: String, required: true, maxlength: 500 },
    correction: { type: String, default: "", maxlength: 300 },
    start: { type: Number, default: null },
    end: { type: Number, default: null },
    unlocated: { type: Boolean },
  },
  { _id: false }
);

const AiWritingBandUpRewriteSchema = new Schema<IAiWritingBandUpRewrite>(
  {
    quote: { type: String, required: true, maxlength: 300 },
    rewrite: { type: String, required: true, maxlength: 600 },
    targetBand: requiredBandField,
    rationaleVi: { type: String, required: true, maxlength: 500 },
    start: { type: Number, default: null },
    end: { type: Number, default: null },
  },
  { _id: false }
);

const AiWritingTaskFeedbackSchema = new Schema<IAiWritingTaskFeedback>(
  {
    task: { type: Number, enum: [1, 2], required: true },
    questionId: { type: Schema.Types.ObjectId, required: true },
    criteria: { type: AiWritingCriteriaSchema, required: true },
    criteriaComments: { type: AiWritingCriteriaCommentsSchema, required: true },
    taskBand: requiredBandField,
    strengths: { type: [String], default: [] },
    priorities: { type: [String], default: [] },
    errors: { type: [AiWritingErrorSchema], default: [] },
    bandUpRewrites: { type: [AiWritingBandUpRewriteSchema], default: [] },
    overallCommentVi: { type: String, required: true, maxlength: 1500 },
    wordCount: { type: Number, required: true, min: 0 },
  },
  { _id: false, suppressReservedKeysWarning: true }
);

const AiWritingUsageSchema = new Schema<IAiWritingUsage>(
  {
    inputTokens: { type: Number, required: true, min: 0 },
    outputTokens: { type: Number, required: true, min: 0 },
    costUsd: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const AiWritingFeedbackSchema = new Schema<IAiWritingFeedback>(
  {
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: {
      type: String,
      enum: AI_WRITING_FEEDBACK_STATUSES,
      required: true,
      default: "queued",
    },
    tasks: { type: [AiWritingTaskFeedbackSchema], default: [] },
    overallWritingScore: optionalBandField,
    model: { type: String, trim: true, maxlength: 200 },
    promptVersion: { type: Number, min: 1 },
    guidelineVersion: { type: Number, min: 1 },
    usage: { type: AiWritingUsageSchema, default: undefined },
    runCount: { type: Number, required: true, default: 1, min: 1 },
    jobId: { type: Schema.Types.ObjectId, ref: "AiJob" },
    errorMessage: { type: String, maxlength: 1000 },
  },
  { timestamps: true, versionKey: false }
);

AiWritingFeedbackSchema.index({ attemptId: 1 }, { unique: true });
AiWritingFeedbackSchema.index({ studentId: 1, createdAt: -1 });
AiWritingFeedbackSchema.index({ jobId: 1 }, { sparse: true });

export const AiWritingFeedbackModel = model<IAiWritingFeedback>(
  "AiWritingFeedback",
  AiWritingFeedbackSchema
);
