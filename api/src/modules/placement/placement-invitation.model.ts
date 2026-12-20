import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type PlacementInvitationStatus =
  | "assigned"
  | "in_progress"
  | "completed"
  | "revoked";

export interface IPlacementInvitation extends mongoose.Document {
  _id: Types.ObjectId;
  studentId: Types.ObjectId;
  examId: Types.ObjectId;
  targetClassId?: Types.ObjectId;
  assignedBy: Types.ObjectId;
  status: PlacementInvitationStatus;
  intakeCompletedAt?: Date;
  attemptId?: Types.ObjectId;
  showScoreAfterSubmit: boolean;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PlacementInvitationSchema = new Schema<IPlacementInvitation>(
  {
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    examId: { type: Schema.Types.ObjectId, ref: "Exam", required: true },
    targetClassId: { type: Schema.Types.ObjectId, ref: "Class" },
    assignedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: {
      type: String,
      enum: ["assigned", "in_progress", "completed", "revoked"],
      default: "assigned",
      required: true,
    },
    intakeCompletedAt: { type: Date },
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt" },
    showScoreAfterSubmit: { type: Boolean, default: true },
    note: { type: String, trim: true, maxlength: 300 },
  },
  { timestamps: true, versionKey: false }
);

PlacementInvitationSchema.index({ studentId: 1, status: 1 });
PlacementInvitationSchema.index(
  { studentId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["assigned", "in_progress"] } },
    name: "unique_active_placement_invitation_per_student",
  }
);
PlacementInvitationSchema.index({ examId: 1, status: 1, createdAt: -1 });
PlacementInvitationSchema.index({ assignedBy: 1, createdAt: -1 });
PlacementInvitationSchema.index({ attemptId: 1 }, { sparse: true });

export const PlacementInvitationModel = model<IPlacementInvitation>(
  "PlacementInvitation",
  PlacementInvitationSchema
);
