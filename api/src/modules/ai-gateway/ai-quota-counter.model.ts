import mongoose, { type Types } from "mongoose";
import { AI_FEATURES, type AiFeature } from "./ai-settings.model.js";

const { Schema, model } = mongoose;

export interface IAiQuotaCounter {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  feature: AiFeature;
  periodKey: string;
  used: number;
  reserved: number;
  updatedAt: Date;
}

const AiQuotaCounterSchema = new Schema<IAiQuotaCounter>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    feature: {
      type: String,
      enum: AI_FEATURES,
      required: true,
    },
    periodKey: {
      type: String,
      required: true,
      trim: true,
    },
    used: {
      type: Number,
      default: 0,
      min: 0,
    },
    reserved: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    collection: "ai_quota_counters",
    timestamps: { createdAt: false, updatedAt: true },
    versionKey: false,
  }
);

AiQuotaCounterSchema.index({ userId: 1, feature: 1, periodKey: 1 }, { unique: true });

export const AiQuotaCounterModel = model<IAiQuotaCounter>(
  "AiQuotaCounter",
  AiQuotaCounterSchema
);
