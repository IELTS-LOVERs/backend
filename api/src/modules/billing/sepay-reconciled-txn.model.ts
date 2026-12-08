import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export type SepayReconciledStatus = "processed" | "unmatched" | "duplicate_transfer";

export interface ISepayReconciledTxn extends mongoose.Document {
  _id: Types.ObjectId;
  apiTxnId: string;
  orderCode?: string;
  referenceCode?: string;
  status: SepayReconciledStatus;
  processedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const SepayReconciledTxnSchema = new Schema<ISepayReconciledTxn>(
  {
    apiTxnId: { type: String, required: true, trim: true },
    orderCode: { type: String, trim: true },
    referenceCode: { type: String, trim: true },
    status: {
      type: String,
      enum: ["processed", "unmatched", "duplicate_transfer"],
      required: true,
    },
    processedAt: { type: Date, default: Date.now, required: true },
  },
  { timestamps: true, versionKey: false }
);

SepayReconciledTxnSchema.index({ apiTxnId: 1 }, { unique: true });
SepayReconciledTxnSchema.index({ processedAt: -1 });

export const SepayReconciledTxnModel = model<ISepayReconciledTxn>(
  "SepayReconciledTxn",
  SepayReconciledTxnSchema
);
