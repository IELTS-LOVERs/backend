import mongoose, { type Types } from "mongoose";
import type { RichDocValue } from "../exams/exam.model.js";
import type { SkillType } from "../questions/question.model.js";

const { Schema, model } = mongoose;

export type CourseAccessModel = "pro_included" | "standalone" | "pro_or_standalone";
export type CourseUnlockMode = "free_order" | "sequential";
export type CourseStatus = "draft" | "published" | "archived";

export interface ICourseStats {
  enrolledCount: number;
  lessonCount: number;
  totalDurationSec: number;
}

export interface ICourse extends mongoose.Document {
  _id: Types.ObjectId;
  slug: string;
  title: string;
  subtitle?: string;
  descriptionDoc?: RichDocValue;
  richMediaIds?: Types.ObjectId[];
  descriptionText: string;
  outcomes: string[];
  coverMediaId?: Types.ObjectId;
  levelTag?: string;
  skills: SkillType[];
  accessModel: CourseAccessModel;
  priceVnd?: number;
  defaultDurationDays?: number | null;
  unlockMode: CourseUnlockMode;
  status: CourseStatus;
  stats: ICourseStats;
  sortOrder: number;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const CourseStatsSchema = new Schema<ICourseStats>(
  {
    enrolledCount: { type: Number, default: 0, min: 0 },
    lessonCount: { type: Number, default: 0, min: 0 },
    totalDurationSec: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const CourseSchema = new Schema<ICourse>(
  {
    slug: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      maxlength: 120,
    },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    subtitle: { type: String, trim: true, maxlength: 300 },
    descriptionDoc: { type: Schema.Types.Mixed, default: undefined },
    richMediaIds: { type: [Schema.Types.ObjectId], default: undefined },
    descriptionText: { type: String, default: "", trim: true, maxlength: 20_000 },
    outcomes: { type: [String], default: [] },
    coverMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    levelTag: { type: String, trim: true, maxlength: 80 },
    skills: {
      type: [
        {
          type: String,
          enum: ["listening", "reading", "writing", "speaking"],
        },
      ],
      default: [],
    },
    accessModel: {
      type: String,
      enum: ["pro_included", "standalone", "pro_or_standalone"],
      default: "pro_included",
      required: true,
    },
    priceVnd: { type: Number, min: 0 },
    defaultDurationDays: { type: Number, min: 1, default: 180 },
    unlockMode: {
      type: String,
      enum: ["free_order", "sequential"],
      default: "free_order",
      required: true,
    },
    status: {
      type: String,
      enum: ["draft", "published", "archived"],
      default: "draft",
      required: true,
    },
    stats: { type: CourseStatsSchema, default: () => ({}) },
    sortOrder: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true, versionKey: false }
);

CourseSchema.index({ slug: 1 }, { unique: true });
CourseSchema.index({ status: 1, sortOrder: 1, createdAt: -1 });
CourseSchema.index({ createdBy: 1, status: 1 });
CourseSchema.index({ coverMediaId: 1 }, { sparse: true });
CourseSchema.index({ richMediaIds: 1 }, { sparse: true });

export const CourseModel = model<ICourse>("Course", CourseSchema);
