import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type WebhookEventStatus = "received" | "processed" | "unmatched" | "failed";

export interface IPaymentWebhookEvent extends mongoose.Document {
  _id: Types.ObjectId;
  provider: "sepay";
  eventId: string;
  verdict: boolean;
  status: WebhookEventStatus;
  orderCode?: string;
  referenceCode?: string;
  accountLast4?: string;
  transferType?: string;
  transferAmount?: number;
  code?: string;
  transactionDate?: Date;
  rawPayload: Record<string, unknown>;
  error?: string;
  receivedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentWebhookEventSchema = new Schema<IPaymentWebhookEvent>(
  {
    provider: { type: String, enum: ["sepay"], default: "sepay", required: true },
    eventId: { type: String, required: true, trim: true },
    verdict: { type: Boolean, required: true },
    status: {
      type: String,
      enum: ["received", "processed", "unmatched", "failed"],
      required: true,
    },
    orderCode: { type: String, trim: true },
    referenceCode: { type: String, trim: true },
    accountLast4: { type: String, trim: true, maxlength: 4 },
    transferType: { type: String, trim: true },
    transferAmount: { type: Number },
    code: { type: String, trim: true },
    transactionDate: { type: Date },
    rawPayload: { type: Schema.Types.Mixed, required: true },
    error: { type: String, trim: true, maxlength: 500 },
    receivedAt: { type: Date, default: Date.now, required: true },
  },
  { timestamps: true, versionKey: false }
);

PaymentWebhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });
PaymentWebhookEventSchema.index({ receivedAt: -1 });
PaymentWebhookEventSchema.index({ orderCode: 1 }, { sparse: true });

export const PaymentWebhookEventModel = model<IPaymentWebhookEvent>(
  "PaymentWebhookEvent",
  PaymentWebhookEventSchema
);
