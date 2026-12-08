import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export const BILLING_PLAN_CODES = [
  "PRO_1M",
  "PRO_3M",
  "PRO_6M",
  "PRO_12M",
  "GRADING_1",
  "GRADING_5",
] as const;

export type BillingPlanCode = (typeof BILLING_PLAN_CODES)[number];
export type BillingPlanType = "subscription" | "grading_pack";

export interface IBillingPlan extends mongoose.Document {
  _id: Types.ObjectId;
  code: BillingPlanCode;
  name: string;
  type: BillingPlanType;
  durationDays?: number;
  gradingCredits?: number;
  priceVnd: number;
  originalPriceVnd?: number;
  features: string[];
  badge?: string;
  isActive: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

const BillingPlanSchema = new Schema<IBillingPlan>(
  {
    code: {
      type: String,
      enum: BILLING_PLAN_CODES,
      required: true,
      uppercase: true,
      trim: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    type: {
      type: String,
      enum: ["subscription", "grading_pack"],
      required: true,
    },
    durationDays: { type: Number, min: 1 },
    gradingCredits: { type: Number, min: 1 },
    priceVnd: { type: Number, required: true, min: 0 },
    originalPriceVnd: { type: Number, min: 0 },
    features: { type: [String], default: [] },
    badge: { type: String, trim: true, maxlength: 60 },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false }
);

BillingPlanSchema.index({ code: 1 }, { unique: true });
BillingPlanSchema.index({ isActive: 1, sortOrder: 1 });

export const BillingPlanModel = model<IBillingPlan>("BillingPlan", BillingPlanSchema);
