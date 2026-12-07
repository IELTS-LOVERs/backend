import mongoose, { type Types } from "mongoose";
import type { SrsQuality } from "../../common/utils/sm2.util.js";

const { Schema, model } = mongoose;

export const REVIEW_LOG_TTL_SECONDS = 365 * 24 * 60 * 60;

export interface IVocabularyReviewSnapshot {
  interval: number;
  easeFactor: number;
  repetitions: number;
}

export interface IVocabularyReviewLog extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  vocabularyId: Types.ObjectId;
  quality: SrsQuality;
  reviewedAt: Date;
  prev: IVocabularyReviewSnapshot;
  next: IVocabularyReviewSnapshot;
  clientReviewId: string;
}

const ReviewSnapshotSchema = new Schema<IVocabularyReviewSnapshot>(
  {
    interval: { type: Number, required: true, min: 0 },
    easeFactor: { type: Number, required: true, min: 1.3 },
    repetitions: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const VocabularyReviewLogSchema = new Schema<IVocabularyReviewLog>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    vocabularyId: {
      type: Schema.Types.ObjectId,
      ref: "UserVocabulary",
      required: true,
    },
    quality: { type: Number, enum: [0, 1, 2, 3, 4, 5], required: true },
    reviewedAt: { type: Date, required: true },
    prev: { type: ReviewSnapshotSchema, required: true },
    next: { type: ReviewSnapshotSchema, required: true },
    clientReviewId: { type: String, required: true, trim: true, maxlength: 100 },
  },
  { timestamps: false, versionKey: false }
);

VocabularyReviewLogSchema.index({ userId: 1, clientReviewId: 1 }, { unique: true });
VocabularyReviewLogSchema.index({ userId: 1, reviewedAt: -1 });
VocabularyReviewLogSchema.index(
  { reviewedAt: 1 },
  { expireAfterSeconds: REVIEW_LOG_TTL_SECONDS }
);

export const VocabularyReviewLogModel = model<IVocabularyReviewLog>(
  "VocabularyReviewLog",
  VocabularyReviewLogSchema
);
