import mongoose, { type Types } from "mongoose";
import type { CreateExamBody } from "../exams/exam.validation.js";
import type { SkillType } from "../questions/question.model.js";

const { Schema, model } = mongoose;

export const EXAM_IMPORT_STATUSES = [
  "uploaded",
  "extracting",
  "parsing",
  "ready",
  "failed",
  "committed",
] as const;

export type ExamImportStatus = (typeof EXAM_IMPORT_STATUSES)[number];

export const EXAM_IMPORT_SOURCE_TYPES = ["docx", "pdf", "text", "images"] as const;
export type ExamImportSourceType = (typeof EXAM_IMPORT_SOURCE_TYPES)[number];

export const EXAM_IMPORT_WARNING_CODES = [
  "missing_answer",
  "needs_image",
  "needs_audio",
  "low_confidence_type",
  "count_mismatch",
  "points_over_40",
  "unsupported_block",
] as const;

export type ExamImportWarningCode = (typeof EXAM_IMPORT_WARNING_CODES)[number];

export interface IExamImportWarning {
  path: string;
  code: ExamImportWarningCode;
  message: string;
}

export interface IExamImportSource {
  mediaId?: Types.ObjectId;
  mediaIds?: Types.ObjectId[];
  rawText?: string;
  mimeType?: string;
  originalName: string;
  size: number;
  pageCount?: number;
  visionPageCount?: number;
}

export interface IExamImportHints {
  kind: "mock" | "practice";
  skill?: SkillType;
  title?: string;
}

export interface IExamImportExtracted {
  textChars: number;
  pagesNeedingVision: number[];
  embeddedImageMediaIds: Types.ObjectId[];
  storageKey?: string;
  preview?: string;
}

export interface IExamImportError {
  code: string;
  message: string;
}

export interface IExamImportJob extends mongoose.Document {
  _id: Types.ObjectId;
  createdBy: Types.ObjectId;
  status: ExamImportStatus;
  sourceType: ExamImportSourceType;
  source: IExamImportSource;
  hints: IExamImportHints;
  extracted?: IExamImportExtracted;
  draft?: CreateExamBody;
  warnings: IExamImportWarning[];
  attemptCount: number;
  aiJobId?: Types.ObjectId;
  examId?: Types.ObjectId;
  error?: IExamImportError;
  createdAt: Date;
  updatedAt: Date;
}

const ExamImportWarningSchema = new Schema<IExamImportWarning>(
  {
    path: { type: String, default: "" },
    code: { type: String, enum: EXAM_IMPORT_WARNING_CODES, required: true },
    message: { type: String, required: true },
  },
  { _id: false }
);

const ExamImportSourceSchema = new Schema<IExamImportSource>(
  {
    mediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    mediaIds: [{ type: Schema.Types.ObjectId, ref: "Media" }],
    rawText: { type: String },
    mimeType: { type: String },
    originalName: { type: String, required: true },
    size: { type: Number, required: true, min: 0 },
    pageCount: { type: Number, min: 0 },
    visionPageCount: { type: Number, min: 0 },
  },
  { _id: false }
);

const ExamImportHintsSchema = new Schema<IExamImportHints>(
  {
    kind: { type: String, enum: ["mock", "practice"], default: "practice", required: true },
    skill: { type: String, enum: ["listening", "reading", "writing", "speaking"] },
    title: { type: String, trim: true },
  },
  { _id: false }
);

const ExamImportExtractedSchema = new Schema<IExamImportExtracted>(
  {
    textChars: { type: Number, required: true, min: 0 },
    pagesNeedingVision: [{ type: Number }],
    embeddedImageMediaIds: [{ type: Schema.Types.ObjectId, ref: "Media" }],
    storageKey: { type: String },
    preview: { type: String },
  },
  { _id: false }
);

const ExamImportJobSchema = new Schema<IExamImportJob>(
  {
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: EXAM_IMPORT_STATUSES,
      default: "uploaded",
      required: true,
    },
    sourceType: {
      type: String,
      enum: EXAM_IMPORT_SOURCE_TYPES,
      default: "docx",
      required: true,
    },
    source: {
      type: ExamImportSourceSchema,
      required: true,
    },
    hints: {
      type: ExamImportHintsSchema,
      default: () => ({ kind: "practice" }),
    },
    extracted: {
      type: ExamImportExtractedSchema,
    },
    draft: {
      type: Schema.Types.Mixed,
    },
    warnings: {
      type: [ExamImportWarningSchema],
      default: [],
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    aiJobId: {
      type: Schema.Types.ObjectId,
      ref: "AiJob",
    },
    examId: {
      type: Schema.Types.ObjectId,
      ref: "Exam",
    },
    error: {
      code: { type: String },
      message: { type: String },
    },
  },
  {
    collection: "exam_import_jobs",
    timestamps: true,
    versionKey: false,
  }
);

ExamImportJobSchema.index({ createdBy: 1, createdAt: -1 });
ExamImportJobSchema.index({ status: 1, updatedAt: 1 });
ExamImportJobSchema.index(
  { updatedAt: 1 },
  {
    expireAfterSeconds: 30 * 24 * 3600,
    partialFilterExpression: { status: "failed" },
  }
);

export const ExamImportJobModel = model<IExamImportJob>("ExamImportJob", ExamImportJobSchema);
