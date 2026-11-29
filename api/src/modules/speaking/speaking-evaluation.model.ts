import mongoose, { type Types } from "mongoose";

export interface SpeakingCriteria { fc: number; lr: number; gra: number; p: number }

export interface SpeakingEvaluation {
  _id: Types.ObjectId;
  studentId: Types.ObjectId;
  classId?: Types.ObjectId;
  teacherId: Types.ObjectId;
  evaluatedAt: Date;
  sessionLabel?: string;
  topic?: string;
  criteria?: SpeakingCriteria;
  overallBand: number;
  notes?: string;
  nextFocus?: string;
  audioMediaId?: Types.ObjectId;
}

const { Schema, model } = mongoose;
const band = { type: Number, min: 0, max: 9, required: true, validate: (value: number) => Number.isInteger(value * 2) };
const criteria = new Schema<SpeakingCriteria>({ fc: band, lr: band, gra: band, p: band }, { _id: false });
const schema = new Schema<SpeakingEvaluation>({
  studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  classId: { type: Schema.Types.ObjectId, ref: "Class" },
  teacherId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  evaluatedAt: { type: Date, required: true },
  sessionLabel: { type: String, trim: true, maxlength: 120 },
  topic: { type: String, trim: true, maxlength: 200 },
  criteria,
  overallBand: band,
  notes: { type: String, trim: true, maxlength: 2000 },
  nextFocus: { type: String, trim: true, maxlength: 500 },
  audioMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
}, { timestamps: true, versionKey: false });

schema.index({ studentId: 1, evaluatedAt: -1 });
schema.index({ classId: 1, evaluatedAt: -1 });
schema.index({ teacherId: 1, evaluatedAt: -1 });
export const SpeakingEvaluationModel = model<SpeakingEvaluation>("SpeakingEvaluation", schema);
