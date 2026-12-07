import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type GradingClaimKind = "writing" | "speaking";

export const GRADING_CLAIM_TTL_MS = 5 * 60 * 1000;

export interface IGradingClaim extends mongoose.Document {
  _id: Types.ObjectId;
  attemptId: Types.ObjectId;
  kind: GradingClaimKind;
  teacherId: Types.ObjectId;
  teacherName: string;
  claimedAt: Date;
  expiresAt: Date;
}

const GradingClaimSchema = new Schema<IGradingClaim>(
  {
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    kind: {
      type: String,
      enum: ["writing", "speaking"],
      required: true,
      default: "writing",
    },
    teacherId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    teacherName: { type: String, required: true, trim: true, maxlength: 200 },
    claimedAt: { type: Date, required: true, default: Date.now },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false, versionKey: false }
);

GradingClaimSchema.index({ attemptId: 1, kind: 1 }, { unique: true });
GradingClaimSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
GradingClaimSchema.index({ teacherId: 1, kind: 1 });

export const GradingClaimModel = model<IGradingClaim>(
  "GradingClaim",
  GradingClaimSchema
);
