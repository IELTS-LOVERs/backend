import mongoose, { type Types } from "mongoose";
import { AI_FEATURES, type AiFeature } from "./ai-settings.model.js";

const { Schema, model } = mongoose;

export interface IAiUsageLog {
  _id: Types.ObjectId;
  feature: AiFeature;
  jobId?: Types.ObjectId;
  userId?: Types.ObjectId;
  model: string;
  promptKey: string;
  promptVersion: number;
  inputTokens: number;
  outputTokens: number;
  audioSeconds?: number;
  costUsd: number;
  latencyMs: number;
  status: "ok" | "error";
  errorCode?: string;
  createdAt: Date;
}

const AiUsageLogSchema = new Schema<IAiUsageLog>(
  {
    feature: {
      type: String,
      enum: AI_FEATURES,
      required: true,
    },
    jobId: {
      type: Schema.Types.ObjectId,
      ref: "AiJob",
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
    model: {
      type: String,
      required: true,
    },
    promptKey: {
      type: String,
      required: true,
    },
    promptVersion: {
      type: Number,
      required: true,
    },
    inputTokens: {
      type: Number,
      default: 0,
      min: 0,
    },
    outputTokens: {
      type: Number,
      default: 0,
      min: 0,
    },
    audioSeconds: {
      type: Number,
      min: 0,
    },
    costUsd: {
      type: Number,
      default: 0,
      min: 0,
    },
    latencyMs: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ["ok", "error"],
      required: true,
    },
    errorCode: {
      type: String,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    collection: "ai_usage_logs",
    versionKey: false,
  }
);

AiUsageLogSchema.index({ createdAt: -1 });
AiUsageLogSchema.index({ userId: 1, createdAt: -1 });
AiUsageLogSchema.index({ feature: 1, createdAt: -1 });

export const AiUsageLogModel = model<IAiUsageLog>("AiUsageLog", AiUsageLogSchema);
