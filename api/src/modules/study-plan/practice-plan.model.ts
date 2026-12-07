import mongoose, { type Types } from "mongoose";
import type { SkillType } from "../questions/question.model.js";

const { Schema, model } = mongoose;

export type PracticePlanStatus = "active" | "archived";

export interface IPracticePlanInputs {
  targetBand: number;
  examDate: Date;
  weeklyHours: number;
  preferredDays: number[];
  focusSkills: SkillType[];
}

export interface IPracticePlanBaseline {
  placementResultId?: Types.ObjectId;
  bands: Partial<Record<SkillType, number>>;
  generatedAt: Date;
}

export interface IPracticePlanItem {
  _id: Types.ObjectId;
  skill: SkillType;
  groupType?: string;
  writingTaskType?: string;
  part?: number;
  targetCount: number;
  minutesEach: number;
  reason: string;
  suggestedExamIds: Types.ObjectId[];
  completedCountSnapshot?: number;
}

export interface IPracticePlanWeek {
  index: number;
  startDate: string;
  endDate: string;
  label: string;
  items: IPracticePlanItem[];
}

export interface IPracticePlan extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  status: PracticePlanStatus;
  inputs: IPracticePlanInputs;
  baseline: IPracticePlanBaseline;
  weeks: IPracticePlanWeek[];
  algorithmVersion: string;
  createdAt: Date;
  updatedAt: Date;
}

const PracticePlanInputsSchema = new Schema<IPracticePlanInputs>(
  {
    targetBand: { type: Number, required: true, min: 4, max: 9 },
    examDate: { type: Date, required: true },
    weeklyHours: { type: Number, required: true, min: 1, max: 40 },
    preferredDays: { type: [{ type: Number, min: 0, max: 6 }], required: true },
    focusSkills: {
      type: [{ type: String, enum: ["listening", "reading", "writing", "speaking"] }],
      default: [],
    },
  },
  { _id: false }
);

const PracticePlanBaselineSchema = new Schema<IPracticePlanBaseline>(
  {
    placementResultId: { type: Schema.Types.ObjectId, ref: "PlacementResult" },
    bands: {
      listening: { type: Number, min: 0, max: 9 },
      reading: { type: Number, min: 0, max: 9 },
      writing: { type: Number, min: 0, max: 9 },
      speaking: { type: Number, min: 0, max: 9 },
    },
    generatedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: false }
);

const PracticePlanItemSchema = new Schema<IPracticePlanItem>(
  {
    skill: {
      type: String,
      enum: ["listening", "reading", "writing", "speaking"],
      required: true,
    },
    groupType: { type: String, trim: true },
    writingTaskType: { type: String, trim: true },
    part: { type: Number, min: 1, max: 4 },
    targetCount: { type: Number, required: true, min: 1 },
    minutesEach: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    suggestedExamIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Exam" }],
      default: [],
    },
    completedCountSnapshot: { type: Number, min: 0 },
  },
  { _id: true }
);

const PracticePlanWeekSchema = new Schema<IPracticePlanWeek>(
  {
    index: { type: Number, required: true, min: 1, max: 12 },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    items: {
      type: [PracticePlanItemSchema],
      default: [],
      validate: {
        validator: (arr: unknown[]) => !Array.isArray(arr) || arr.length <= 12,
        message: "Mỗi tuần tối đa 12 mục luyện tập.",
      },
    },
  },
  { _id: false }
);

const PracticePlanSchema = new Schema<IPracticePlan>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: {
      type: String,
      enum: ["active", "archived"],
      default: "active",
      required: true,
    },
    inputs: { type: PracticePlanInputsSchema, required: true },
    baseline: { type: PracticePlanBaselineSchema, required: true },
    weeks: {
      type: [PracticePlanWeekSchema],
      default: [],
      validate: {
        validator: (arr: unknown[]) => !Array.isArray(arr) || arr.length <= 12,
        message: "Kế hoạch tối đa 12 tuần.",
      },
    },
    algorithmVersion: { type: String, default: "plan.v1", required: true },
  },
  { timestamps: true, versionKey: false }
);

PracticePlanSchema.index(
  { userId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "active" },
    name: "unique_active_practice_plan_per_user",
  }
);
PracticePlanSchema.index({ userId: 1, createdAt: -1 });

export const PracticePlanModel = model<IPracticePlan>(
  "PracticePlan",
  PracticePlanSchema
);
