import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type TeacherGradingSkill = "writing" | "speaking";
export type TeacherGradingRequestStatus =
  | "pending_assignment"
  | "queued"
  | "assigned"
  | "completed"
  | "cancelled";

export const ACTIVE_TEACHER_GRADING_STATUSES: readonly TeacherGradingRequestStatus[] = [
  "pending_assignment",
  "queued",
  "assigned",
];

export interface ITeacherGradingRequest extends mongoose.Document {
  _id: Types.ObjectId;
  studentId: Types.ObjectId;
  attemptId: Types.ObjectId;
  skill: TeacherGradingSkill;
  status: TeacherGradingRequestStatus;
  creditsUsed: number;
  source: "credit" | "order";
  orderId?: Types.ObjectId;
  assignedTeacherId?: Types.ObjectId;
  completedBy?: Types.ObjectId;
  completedAt?: Date;
  gradingClaimExpiresAt?: Date;
  studentNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const TeacherGradingRequestSchema = new Schema<ITeacherGradingRequest>(
  {
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    skill: { type: String, enum: ["writing", "speaking"], required: true },
    status: {
      type: String,
      enum: ["pending_assignment", "queued", "assigned", "completed", "cancelled"],
      default: "queued",
      required: true,
    },
    creditsUsed: { type: Number, default: 1, min: 0 },
    source: { type: String, enum: ["credit", "order"], default: "credit" },
    orderId: { type: Schema.Types.ObjectId, ref: "PaymentOrder" },
    assignedTeacherId: { type: Schema.Types.ObjectId, ref: "User" },
    completedBy: { type: Schema.Types.ObjectId, ref: "User" },
    completedAt: { type: Date },
    gradingClaimExpiresAt: { type: Date },
    studentNote: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true, versionKey: false }
);

TeacherGradingRequestSchema.index(
  { attemptId: 1, skill: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ["pending_assignment", "queued", "assigned"] },
    },
  }
);
TeacherGradingRequestSchema.index({ status: 1, skill: 1, createdAt: 1 });
TeacherGradingRequestSchema.index({ studentId: 1, createdAt: -1 });
TeacherGradingRequestSchema.index({ attemptId: 1, createdAt: -1 });
TeacherGradingRequestSchema.index({ orderId: 1 }, { sparse: true });

export const TeacherGradingRequestModel = model<ITeacherGradingRequest>(
  "TeacherGradingRequest",
  TeacherGradingRequestSchema
);
