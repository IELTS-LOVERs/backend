import mongoose, { type Types } from "mongoose";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { UserModel, type IMilestoneTestEntry } from "../users/user.model.js";
import { PlacementInvitationModel } from "./placement-invitation.model.js";

const { Schema, model } = mongoose;

export interface IPlacementGroupTypeStat {
  skill: "listening" | "reading";
  groupType: string;
  correct: number;
  total: number;
  accuracyPct: number;
}

export interface IPlacementBandEstimate {
  band: number;
  isEstimate: boolean;
}

export interface IPlacementEstimatedBands {
  listening?: IPlacementBandEstimate;
  reading?: IPlacementBandEstimate;
  writing?: number;
  speaking?: number;
}

export interface IPlacementResult extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  attemptId: Types.ObjectId;
  examId: Types.ObjectId;
  invitationId?: Types.ObjectId;
  groupTypeStats: IPlacementGroupTypeStat[];
  weakGroupTypes: string[];
  estimatedBands: IPlacementEstimatedBands;
  syncedToEntranceMilestoneAt?: Date;
  visibleToStudent: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const PlacementGroupTypeStatSchema = new Schema<IPlacementGroupTypeStat>(
  {
    skill: { type: String, enum: ["listening", "reading"], required: true },
    groupType: { type: String, required: true, trim: true },
    correct: { type: Number, required: true, min: 0 },
    total: { type: Number, required: true, min: 0 },
    accuracyPct: { type: Number, required: true, min: 0, max: 100 },
  },
  { _id: false }
);

const PlacementBandEstimateSchema = new Schema<IPlacementBandEstimate>(
  {
    band: { type: Number, required: true, min: 0, max: 9 },
    isEstimate: { type: Boolean, required: true, default: false },
  },
  { _id: false }
);

const PlacementEstimatedBandsSchema = new Schema<IPlacementEstimatedBands>(
  {
    listening: { type: PlacementBandEstimateSchema, default: undefined },
    reading: { type: PlacementBandEstimateSchema, default: undefined },
    writing: { type: Number, min: 0, max: 9 },
    speaking: { type: Number, min: 0, max: 9 },
  },
  { _id: false }
);

const PlacementResultSchema = new Schema<IPlacementResult>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    examId: { type: Schema.Types.ObjectId, ref: "Exam", required: true },
    invitationId: { type: Schema.Types.ObjectId, ref: "PlacementInvitation" },
    groupTypeStats: { type: [PlacementGroupTypeStatSchema], default: [] },
    weakGroupTypes: { type: [String], default: [] },
    estimatedBands: { type: PlacementEstimatedBandsSchema, default: {} },
    syncedToEntranceMilestoneAt: { type: Date },
    visibleToStudent: { type: Boolean, default: true },
  },
  { timestamps: true, versionKey: false }
);

PlacementResultSchema.index({ attemptId: 1 }, { unique: true });
PlacementResultSchema.index({ userId: 1, createdAt: -1 });

export const PlacementResultModel = model<IPlacementResult>(
  "PlacementResult",
  PlacementResultSchema
);

export interface EntranceMilestonePatch {
  testDate?: Date;
  testDateIfUnset?: Date;
  listening?: number;
  reading?: number;
  writing?: number;
  speaking?: number;
}

export async function upsertEntranceMilestone(
  userId: Types.ObjectId | string,
  patch: EntranceMilestonePatch
): Promise<void> {
  const user = (await UserModel.findById(userId)
    .select("milestoneTests")
    .lean()) as unknown as {
    _id: Types.ObjectId;
    milestoneTests?: IMilestoneTestEntry[];
  } | null;

  if (!user) return;

  const list = [...(user.milestoneTests ?? [])];
  const idx = list.findIndex((entry) => entry.milestoneKey === "entrance");
  const existing = idx >= 0 ? list[idx] : undefined;

  const nextEntry: IMilestoneTestEntry = {
    milestoneKey: "entrance",
    ...(existing?.label !== undefined ? { label: existing.label } : {}),
    testDate:
      patch.testDate ?? existing?.testDate ?? patch.testDateIfUnset ?? null,
    listening:
      patch.listening !== undefined
        ? patch.listening
        : (existing?.listening ?? null),
    reading:
      patch.reading !== undefined ? patch.reading : (existing?.reading ?? null),
    writing:
      patch.writing !== undefined ? patch.writing : (existing?.writing ?? null),
    speaking:
      patch.speaking !== undefined
        ? patch.speaking
        : (existing?.speaking ?? null),
    ...(existing?.notes !== undefined ? { notes: existing.notes } : {}),
  };

  if (idx >= 0) {
    list[idx] = nextEntry;
  } else {
    list.unshift(nextEntry);
  }

  await UserModel.updateOne(
    { _id: userId },
    { $set: { milestoneTests: list } }
  );
  invalidateAuthUserCache(userId.toString());
}

export async function resolveHiddenPlacementAttemptIdsForStudent(
  studentId: string
): Promise<Set<string>> {
  const studentObjId = mongoose.isValidObjectId(studentId)
    ? new mongoose.Types.ObjectId(studentId)
    : studentId;

  const [hiddenResults, hiddenInvitations] = await Promise.all([
    PlacementResultModel.find({
      userId: studentObjId,
      visibleToStudent: false,
    })
      .select("attemptId")
      .lean(),
    PlacementInvitationModel.find({
      studentId: studentObjId,
      $or: [{ showScoreAfterSubmit: false }, { status: "revoked" }],
      attemptId: { $ne: null },
    })
      .select("attemptId showScoreAfterSubmit status")
      .lean(),
  ]);

  const ids = new Set<string>();
  for (const row of hiddenResults ?? []) {
    if (row.attemptId) {
      ids.add(row.attemptId.toString());
    }
  }
  for (const inv of hiddenInvitations ?? []) {
    if ((inv.showScoreAfterSubmit === false || inv.status === "revoked") && inv.attemptId) {
      ids.add(inv.attemptId.toString());
    }
  }
  return ids;
}
