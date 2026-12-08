import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type SubscriptionSource = "vietqr" | "admin_grant" | "trial";
export type SubscriptionStatus = "active" | "expired" | "cancelled";
export type SubscriptionHistoryAction =
  | "activated"
  | "renewed"
  | "admin_grant"
  | "trial_grant"
  | "expired"
  | "cancelled";

export interface ISubscriptionHistoryEntry {
  action: SubscriptionHistoryAction;
  source: SubscriptionSource;
  planCode?: string;
  orderId?: Types.ObjectId;
  grantedBy?: Types.ObjectId;
  daysDelta?: number | null;
  note?: string;
  at: Date;
}

export interface ISubscription extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  planCode: string;
  source: SubscriptionSource;
  startedAt: Date;
  endAt: Date | null;
  status: SubscriptionStatus;
  history: ISubscriptionHistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const SubscriptionHistorySchema = new Schema<ISubscriptionHistoryEntry>(
  {
    action: {
      type: String,
      enum: [
        "activated",
        "renewed",
        "admin_grant",
        "trial_grant",
        "expired",
        "cancelled",
      ],
      required: true,
    },
    source: {
      type: String,
      enum: ["vietqr", "admin_grant", "trial"],
      required: true,
    },
    planCode: { type: String, trim: true },
    orderId: { type: Schema.Types.ObjectId, ref: "PaymentOrder" },
    grantedBy: { type: Schema.Types.ObjectId, ref: "User" },
    daysDelta: { type: Number, default: null },
    note: { type: String, trim: true, maxlength: 500 },
    at: { type: Date, default: Date.now, required: true },
  },
  { _id: false }
);

const SubscriptionSchema = new Schema<ISubscription>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    planCode: { type: String, required: true, trim: true },
    source: {
      type: String,
      enum: ["vietqr", "admin_grant", "trial"],
      required: true,
    },
    startedAt: { type: Date, required: true, default: Date.now },
    endAt: { type: Date, default: null },
    status: {
      type: String,
      enum: ["active", "expired", "cancelled"],
      default: "active",
      required: true,
    },
    history: { type: [SubscriptionHistorySchema], default: [] },
  },
  { timestamps: true, versionKey: false }
);

SubscriptionSchema.index({ userId: 1 }, { unique: true });
SubscriptionSchema.index({ status: 1, endAt: 1 });

export const SubscriptionModel = model<ISubscription>(
  "Subscription",
  SubscriptionSchema
);
