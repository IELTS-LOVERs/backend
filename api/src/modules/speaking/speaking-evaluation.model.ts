import mongoose, { type Types } from "mongoose";

export interface SpeakingCriteria { fc: number; lr: number; gra: number; p: number }

export type SpeakingEvaluationSource = "class_session" | "attempt";

export interface SpeakingEvaluationMarker {
  atSec: number;
  note: string;
}

export interface SpeakingPerQuestionFeedback {
  questionId: Types.ObjectId;
  note?: string;
  markers?: SpeakingEvaluationMarker[];
}

export interface SpeakingEvaluation {
  _id: Types.ObjectId;
  studentId: Types.ObjectId;
  classId?: Types.ObjectId;
  teacherId: Types.ObjectId;
  attemptId?: Types.ObjectId;
  examId?: Types.ObjectId;
  source: SpeakingEvaluationSource;
  countsTowardBand: boolean;
  evaluatedAt: Date;
  sessionLabel?: string;
  topic?: string;
  criteria?: SpeakingCriteria;
  overallBand: number;
  notes?: string;
  nextFocus?: string;
  audioMediaId?: Types.ObjectId;
  perQuestion?: SpeakingPerQuestionFeedback[];
}

const { Schema, model } = mongoose;
const band = { type: Number, min: 0, max: 9, required: true, validate: (value: number) => Number.isInteger(value * 2) };
const criteria = new Schema<SpeakingCriteria>({ fc: band, lr: band, gra: band, p: band }, { _id: false });
const markerSchema = new Schema<SpeakingEvaluationMarker>(
  {
    atSec: { type: Number, required: true, min: 0, max: 600 },
    note: { type: String, required: true, trim: true, maxlength: 300 },
  },
  { _id: false }
);
const perQuestionSchema = new Schema<SpeakingPerQuestionFeedback>(
  {
    questionId: { type: Schema.Types.ObjectId, required: true },
    note: { type: String, trim: true, maxlength: 1000 },
    markers: { type: [markerSchema], default: undefined },
  },
  { _id: false }
);
const schema = new Schema<SpeakingEvaluation>({
  studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  classId: { type: Schema.Types.ObjectId, ref: "Class" },
  teacherId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  attemptId: { type: Schema.Types.ObjectId, ref: "Attempt" },
  examId: { type: Schema.Types.ObjectId, ref: "Exam" },
  source: {
    type: String,
    enum: ["class_session", "attempt"],
    default: "class_session",
    required: true,
  },
  countsTowardBand: { type: Boolean, default: true, required: true },
  evaluatedAt: { type: Date, required: true },
  sessionLabel: { type: String, trim: true, maxlength: 120 },
  topic: { type: String, trim: true, maxlength: 200 },
  criteria,
  overallBand: band,
  notes: { type: String, trim: true, maxlength: 2000 },
  nextFocus: { type: String, trim: true, maxlength: 500 },
  audioMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
  perQuestion: { type: [perQuestionSchema], default: undefined },
}, { timestamps: true, versionKey: false });

schema.index({ studentId: 1, evaluatedAt: -1 });
schema.index({ classId: 1, evaluatedAt: -1 });
schema.index({ teacherId: 1, evaluatedAt: -1 });
schema.index(
  { attemptId: 1 },
  { unique: true, partialFilterExpression: { attemptId: { $exists: true } } }
);
export const SpeakingEvaluationModel = model<SpeakingEvaluation>("SpeakingEvaluation", schema);
