import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export interface ISepayReconcileCursor extends mongoose.Document {
  _id: Types.ObjectId;
  key: string;
  lastApiTxnId?: string;
  lastRunAt?: Date;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

const SepayReconcileCursorSchema = new Schema<ISepayReconcileCursor>(
  {
    key: { type: String, required: true, default: "default" },
    lastApiTxnId: { type: String, trim: true },
    lastRunAt: { type: Date },
    lastError: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true, versionKey: false }
);

SepayReconcileCursorSchema.index({ key: 1 }, { unique: true });

export const SepayReconcileCursorModel = model<ISepayReconcileCursor>(
  "SepayReconcileCursor",
  SepayReconcileCursorSchema
);
