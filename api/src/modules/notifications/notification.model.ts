import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export const NOTIFICATION_TTL_SECONDS = 90 * 24 * 60 * 60; // 7776000 seconds (90 days)

export type InAppNotificationType =
  | "grading_done"
  | "ai_done"
  | "billing_paid"
  | "assignment_new"
  | "course_enrolled"
  | "system";

export interface IInAppNotification extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  type: InAppNotificationType;
  title: string;
  body: string;
  linkUrl?: string;
  isRead: boolean;
  readAt?: Date | null;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

const InAppNotificationSchema = new Schema<IInAppNotification>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    type: {
      type: String,
      enum: [
        "grading_done",
        "ai_done",
        "billing_paid",
        "assignment_new",
        "course_enrolled",
        "system",
      ],
      required: true,
    },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    body: { type: String, required: true, trim: true, maxlength: 500 },
    linkUrl: { type: String, trim: true, maxlength: 500 },
    isRead: { type: Boolean, default: false, required: true },
    readAt: { type: Date, default: null },
    metadata: { type: Schema.Types.Mixed, default: undefined },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  { timestamps: false, versionKey: false }
);

InAppNotificationSchema.index({ userId: 1, isRead: 1, createdAt: -1 });
InAppNotificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: NOTIFICATION_TTL_SECONDS }
);

export const InAppNotificationModel = model<IInAppNotification>(
  "InAppNotification",
  InAppNotificationSchema
);
