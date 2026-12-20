import mongoose, { type Types } from "mongoose";
import { env } from "../../config/env.js";

const { Schema, model } = mongoose;

export const AI_FEATURES = [
  "writing_feedback",
  "speaking_feedback",
  "dictionary_ai",
  "exam_import",
] as const;

export type AiFeature = (typeof AI_FEATURES)[number];

export type FreeTierAccessMode = "pro_only" | "limited_free";

export interface IFeatureQuotaLimit {
  daily: number;
  monthly: number;
}

export interface IAiGuidelineEntry {
  text: string;
  version: number;
  updatedBy?: Types.ObjectId;
  updatedAt?: Date;
}

export interface IAiSettings {
  _id: string;
  models: {
    text: string;
    vision: string;
    audio: string;
    audioFallback?: string;
    stt: string;
    sttFallback?: string;
  };
  quotas: {
    FREE: Record<AiFeature, IFeatureQuotaLimit>;
    PRO: Record<AiFeature, IFeatureQuotaLimit>;
    staff: {
      unlimited: boolean;
    };
  };
  guidelines: {
    writing_feedback?: IAiGuidelineEntry;
    speaking_feedback?: IAiGuidelineEntry;
  };
  featureToggles: Record<AiFeature, boolean>;
  freeTierPolicy: {
    writingAccess: FreeTierAccessMode;
    speakingAccess: FreeTierAccessMode;
  };
  monthlyBudgetUsd?: number;
  lastOkAt?: Date;
  lastErrorAt?: Date;
  updatedAt: Date;
}

const FeatureQuotaLimitSchema = new Schema<IFeatureQuotaLimit>(
  {
    daily: { type: Number, required: true, min: 0 },
    monthly: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const TierQuotasSchema = new Schema<Record<AiFeature, IFeatureQuotaLimit>>(
  {
    writing_feedback: { type: FeatureQuotaLimitSchema, required: true },
    speaking_feedback: { type: FeatureQuotaLimitSchema, required: true },
    dictionary_ai: { type: FeatureQuotaLimitSchema, required: true },
    exam_import: { type: FeatureQuotaLimitSchema, required: true },
  },
  { _id: false }
);

const GuidelineEntrySchema = new Schema<IAiGuidelineEntry>(
  {
    text: { type: String, default: "", maxlength: 20_000 },
    version: { type: Number, required: true, min: 1, default: 1 },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    updatedAt: { type: Date },
  },
  { _id: false }
);

const AiSettingsSchema = new Schema<IAiSettings>(
  {
    _id: { type: String, default: "global" },
    models: {
      text: { type: String, required: true, trim: true },
      vision: { type: String, required: true, trim: true },
      audio: { type: String, required: true, trim: true },
      audioFallback: { type: String, trim: true },
      stt: { type: String, required: true, trim: true },
      sttFallback: { type: String, trim: true },
    },
    quotas: {
      FREE: { type: TierQuotasSchema, required: true },
      PRO: { type: TierQuotasSchema, required: true },
      staff: {
        unlimited: { type: Boolean, default: true },
      },
    },
    guidelines: {
      writing_feedback: { type: GuidelineEntrySchema },
      speaking_feedback: { type: GuidelineEntrySchema },
    },
    featureToggles: {
      writing_feedback: { type: Boolean, default: true },
      speaking_feedback: { type: Boolean, default: true },
      dictionary_ai: { type: Boolean, default: true },
      exam_import: { type: Boolean, default: true },
    },
    freeTierPolicy: {
      writingAccess: {
        type: String,
        enum: ["pro_only", "limited_free"],
        default: "limited_free",
      },
      speakingAccess: {
        type: String,
        enum: ["pro_only", "limited_free"],
        default: "limited_free",
      },
    },
    monthlyBudgetUsd: { type: Number, min: 0 },
    lastOkAt: { type: Date },
    lastErrorAt: { type: Date },
  },
  {
    collection: "ai_settings",
    timestamps: { createdAt: false, updatedAt: true },
    versionKey: false,
  }
);

export const AiSettingsModel = model<IAiSettings>("AiSettings", AiSettingsSchema);

export function buildDefaultAiSettings(): Omit<IAiSettings, "updatedAt"> {
  return {
    _id: "global",
    models: {
      text: env.AI_MODEL_TEXT,
      vision: env.AI_MODEL_VISION,
      audio: env.AI_MODEL_AUDIO,
      audioFallback: "google/gemini-2.5-flash-lite",
      stt: env.AI_MODEL_STT,
      sttFallback: "google/gemini-2.5-flash-lite",
    },
    quotas: {
      FREE: {
        writing_feedback: { daily: 2, monthly: 20 },
        speaking_feedback: { daily: 2, monthly: 20 },
        dictionary_ai: { daily: 0, monthly: 0 },
        exam_import: { daily: 0, monthly: 0 },
      },
      PRO: {
        writing_feedback: { daily: 10, monthly: 150 },
        speaking_feedback: { daily: 10, monthly: 150 },
        dictionary_ai: { daily: 100, monthly: 1500 },
        exam_import: { daily: 0, monthly: 0 },
      },
      staff: { unlimited: true },
    },
    guidelines: {},
    featureToggles: {
      writing_feedback: true,
      speaking_feedback: true,
      dictionary_ai: true,
      exam_import: true,
    },
    freeTierPolicy: {
      writingAccess: "limited_free",
      speakingAccess: "limited_free",
    },
  };
}

export async function ensureDefaultAiSettings(): Promise<IAiSettings> {
  const defaults = buildDefaultAiSettings();
  try {
    const doc = await AiSettingsModel.findOneAndUpdate(
      { _id: "global" },
      { $setOnInsert: defaults },
      { upsert: true, returnDocument: "after" }
    ).lean();
    if (doc) return doc as IAiSettings;
  } catch (error: unknown) {
    const code = (error as { code?: number })?.code;
    if (code !== 11000) throw error;
  }

  const existing = await AiSettingsModel.findById("global").lean();
  if (existing) return existing as IAiSettings;

  return { ...defaults, updatedAt: new Date() };
}

export async function getAiSettings(): Promise<IAiSettings> {
  const existing = await AiSettingsModel.findById("global").lean();
  if (existing) return existing as IAiSettings;
  return ensureDefaultAiSettings();
}
