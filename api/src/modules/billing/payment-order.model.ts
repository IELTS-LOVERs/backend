import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type PaymentOrderItemType = "plan" | "course";
export type PaymentOrderStatus =
  | "pending"
  | "paid"
  | "expired"
  | "cancelled"
  | "amount_mismatch";
export type PaymentPaidSource = "webhook" | "reconciliation" | "admin";

export interface IPaymentOrderBankInfo {
  bankCode: string;
  accountNumber: string;
  accountName: string;
  transferContent: string;
}

export interface IPaymentOrder extends mongoose.Document {
  _id: Types.ObjectId;
  orderCode: string;
  userId: Types.ObjectId;
  itemType: PaymentOrderItemType;
  itemId: string;
  planId?: Types.ObjectId;
  planCode?: string;
  courseId?: Types.ObjectId;
  targetAttemptId?: Types.ObjectId;
  targetSkill?: "writing" | "speaking";
  amountVnd: number;
  status: PaymentOrderStatus;
  paidSource?: PaymentPaidSource;
  qrImageUrl: string;
  bankInfo: IPaymentOrderBankInfo;
  sepayTransactionId?: string;
  referenceCode?: string;
  paidAt?: Date;
  fulfillmentPending?: boolean;
  expiresAt: Date;
  confirmedBy?: Types.ObjectId;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}

const BankInfoSchema = new Schema<IPaymentOrderBankInfo>(
  {
    bankCode: { type: String, required: true, trim: true },
    accountNumber: { type: String, required: true, trim: true },
    accountName: { type: String, required: true, trim: true },
    transferContent: { type: String, required: true, trim: true },
  },
  { _id: false }
);

const PaymentOrderSchema = new Schema<IPaymentOrder>(
  {
    orderCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    itemType: { type: String, enum: ["plan", "course"], required: true },
    itemId: { type: String, required: true, trim: true },
    planId: { type: Schema.Types.ObjectId, ref: "BillingPlan" },
    planCode: { type: String, trim: true },
    courseId: { type: Schema.Types.ObjectId, ref: "Course" },
    targetAttemptId: { type: Schema.Types.ObjectId, ref: "Attempt" },
    targetSkill: { type: String, enum: ["writing", "speaking"] },
    amountVnd: { type: Number, required: true, min: 1 },
    status: {
      type: String,
      enum: ["pending", "paid", "expired", "cancelled", "amount_mismatch"],
      default: "pending",
    },
    paidSource: {
      type: String,
      enum: ["webhook", "reconciliation", "admin"],
    },
    qrImageUrl: { type: String, required: true },
    bankInfo: { type: BankInfoSchema, required: true },
    sepayTransactionId: { type: String, trim: true },
    referenceCode: { type: String, trim: true },
    paidAt: { type: Date },
    fulfillmentPending: { type: Boolean },
    expiresAt: { type: Date, required: true },
    confirmedBy: { type: Schema.Types.ObjectId, ref: "User" },
    note: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true, versionKey: false }
);

PaymentOrderSchema.index({ orderCode: 1 }, { unique: true });
PaymentOrderSchema.index({ "bankInfo.transferContent": 1 }, { unique: true });
PaymentOrderSchema.index({ userId: 1, createdAt: -1 });
PaymentOrderSchema.index({ status: 1, expiresAt: 1 });

export const PaymentOrderModel = model<IPaymentOrder>("PaymentOrder", PaymentOrderSchema);
