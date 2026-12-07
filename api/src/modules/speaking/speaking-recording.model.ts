import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export const SPEAKING_RECORDING_MIME_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
] as const;
export type SpeakingRecordingMimeType = (typeof SPEAKING_RECORDING_MIME_TYPES)[number];

export const SPEAKING_RECORDING_STATUSES = [
  "pending",
  "uploaded",
  "discarded",
] as const;
export type SpeakingRecordingStatus = (typeof SPEAKING_RECORDING_STATUSES)[number];

export interface ISpeechActivitySegment {
  start: number;
  end: number;
}

export interface ISpeakingRecording {
  _id: Types.ObjectId;
  attemptId: Types.ObjectId;
  studentId: Types.ObjectId;
  examId: Types.ObjectId;
  sectionId: Types.ObjectId;
  questionId: Types.ObjectId;
  part: 1 | 2 | 3;
  take: number;
  isSelected: boolean;
  mediaId: Types.ObjectId;
  mimeType: SpeakingRecordingMimeType;
  durationMs: number;
  speechActivity: ISpeechActivitySegment[];
  transcript?: string;
  status: SpeakingRecordingStatus;
  presignedAt: Date;
  confirmedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const SpeechActivitySegmentSchema = new Schema<ISpeechActivitySegment>(
  {
    start: { type: Number, required: true, min: 0 },
    end: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const SpeakingRecordingSchema = new Schema<ISpeakingRecording>(
  {
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    examId: { type: Schema.Types.ObjectId, ref: "Exam", required: true },
    sectionId: { type: Schema.Types.ObjectId, required: true },
    questionId: { type: Schema.Types.ObjectId, required: true },
    part: { type: Number, enum: [1, 2, 3], required: true },
    take: { type: Number, required: true, min: 1 },
    isSelected: { type: Boolean, default: false, required: true },
    mediaId: { type: Schema.Types.ObjectId, ref: "Media", required: true },
    mimeType: {
      type: String,
      enum: SPEAKING_RECORDING_MIME_TYPES,
      required: true,
    },
    durationMs: { type: Number, min: 0, max: 300_000, default: 0 },
    speechActivity: {
      type: [SpeechActivitySegmentSchema],
      default: [],
      validate: {
        validator: (arr: ISpeechActivitySegment[]) => arr.length <= 500,
        message: "Số lượng đoạn speechActivity tối đa 500.",
      },
    },
    transcript: { type: String, maxlength: 20_000 },
    status: {
      type: String,
      enum: SPEAKING_RECORDING_STATUSES,
      default: "pending",
      required: true,
    },
    presignedAt: { type: Date, required: true, default: Date.now },
    confirmedAt: { type: Date },
  },
  { timestamps: true, versionKey: false }
);

SpeakingRecordingSchema.index({ attemptId: 1, questionId: 1, take: -1 });
SpeakingRecordingSchema.index(
  { attemptId: 1, questionId: 1, isSelected: 1 },
  {
    unique: true,
    partialFilterExpression: { isSelected: true },
  }
);
SpeakingRecordingSchema.index({ status: 1, createdAt: 1 });

export const SpeakingRecordingModel = model<ISpeakingRecording>(
  "SpeakingRecording",
  SpeakingRecordingSchema
);
