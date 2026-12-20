import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export const AI_JOB_TYPES = [
  "writing_feedback",
  "speaking_feedback",
  "exam_import_parse",
  "exam_import",
  "dictionary_ai",
] as const;

export type AiJobType = (typeof AI_JOB_TYPES)[number];

export const AI_JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export type AiJobStatus = (typeof AI_JOB_STATUSES)[number];

export interface IAiJobTargetRef {
  kind: "attempt" | "import_job" | "other";
  id: Types.ObjectId;
}

export interface IAiJobResultRef {
  collection: string;
  id: Types.ObjectId;
}

export interface IAiJobError {
  code: string;
  message: string;
}

export interface IAiJob {
  _id: Types.ObjectId;
  type: AiJobType;
  status: AiJobStatus;
  requestedBy: Types.ObjectId;
  targetRef: IAiJobTargetRef;
  idempotencyKey: string;
  quotaReservationId?: string;
  attempts: number;
  runAfter: Date;
  lockedUntil?: Date;
  payload?: Record<string, unknown>;
  resultRef?: IAiJobResultRef;
  error?: IAiJobError;
  progress: number;
  stage?: string;
  startedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const AiJobSchema = new Schema<IAiJob>(
  {
    type: {
      type: String,
      enum: AI_JOB_TYPES,
      required: true,
    },
    status: {
      type: String,
      enum: AI_JOB_STATUSES,
      default: "queued",
      required: true,
    },
    requestedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    targetRef: {
      kind: {
        type: String,
        enum: ["attempt", "import_job", "other"],
        required: true,
      },
      id: {
        type: Schema.Types.ObjectId,
        required: true,
      },
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
    },
    quotaReservationId: {
      type: String,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    runAfter: {
      type: Date,
      default: Date.now,
    },
    lockedUntil: {
      type: Date,
    },
    payload: {
      type: Schema.Types.Mixed,
    },
    resultRef: {
      collection: { type: String },
      id: { type: Schema.Types.ObjectId },
    },
    error: {
      code: { type: String },
      message: { type: String },
    },
    progress: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    stage: {
      type: String,
    },
    startedAt: {
      type: Date,
    },
    finishedAt: {
      type: Date,
    },
  },
  {
    collection: "ai_jobs",
    timestamps: true,
    versionKey: false,
  }
);

AiJobSchema.index({ status: 1, runAfter: 1 });
AiJobSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["queued", "running"] } },
  }
);
AiJobSchema.index({ "targetRef.id": 1, type: 1, createdAt: -1 });
AiJobSchema.index(
  { createdAt: 1 },
  {
    expireAfterSeconds: 180 * 24 * 60 * 60,
    partialFilterExpression: { status: { $in: ["succeeded", "failed", "cancelled"] } },
  }
);

export const AiJobModel = model<IAiJob>("AiJob", AiJobSchema);
