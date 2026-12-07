import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export const MAX_REVISION_BASE_TEXT_LENGTH = 30_000;
export const MAX_REVISION_SUGGESTIONS = 500;

export const SUGGESTION_KINDS = ["insert", "delete", "replace"] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

export const SUGGESTION_AUTHOR_ROLES = ["teacher", "admin", "ai"] as const;
export type SuggestionAuthorRole = (typeof SUGGESTION_AUTHOR_ROLES)[number];

export const SUGGESTION_STATUSES = ["pending", "accepted", "rejected"] as const;
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];

export const SUGGESTION_RESOLVER_ROLES = ["teacher", "admin", "student"] as const;
export type SuggestionResolverRole = (typeof SUGGESTION_RESOLVER_ROLES)[number];

export interface IWritingSuggestion {
  sid: string;
  kind: SuggestionKind;
  authorId: Types.ObjectId;
  authorRole: SuggestionAuthorRole;
  authorName: string;
  comment?: string;
  status: SuggestionStatus;
  createdAt: Date;
  resolvedBy?: Types.ObjectId;
  resolvedRole?: SuggestionResolverRole;
  resolvedAt?: Date;
  aiErrorCategory?: string;
}

export interface IWritingRevision extends mongoose.Document {
  _id: Types.ObjectId;
  attemptId: Types.ObjectId;
  questionId: Types.ObjectId;
  task: 1 | 2;
  studentId: Types.ObjectId;
  baseText: string;
  baseHash: string;
  docJson: Record<string, unknown>;
  suggestions: IWritingSuggestion[];
  version: number;
  publishedToStudent: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const WritingSuggestionSchema = new Schema<IWritingSuggestion>(
  {
    sid: { type: String, required: true, trim: true, maxlength: 128 },
    kind: { type: String, enum: SUGGESTION_KINDS, required: true },
    authorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    authorRole: { type: String, enum: SUGGESTION_AUTHOR_ROLES, required: true },
    authorName: { type: String, required: true, trim: true, maxlength: 200 },
    comment: { type: String, trim: true, maxlength: 1000 },
    status: {
      type: String,
      enum: SUGGESTION_STATUSES,
      required: true,
      default: "pending",
    },
    createdAt: { type: Date, required: true, default: Date.now },
    resolvedBy: { type: Schema.Types.ObjectId, ref: "User" },
    resolvedRole: { type: String, enum: SUGGESTION_RESOLVER_ROLES },
    resolvedAt: { type: Date },
    aiErrorCategory: { type: String, trim: true, maxlength: 64 },
  },
  { _id: false }
);

const WritingRevisionSchema = new Schema<IWritingRevision>(
  {
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    questionId: { type: Schema.Types.ObjectId, required: true },
    task: { type: Number, enum: [1, 2], required: true },
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    baseText: {
      type: String,
      default: "",
      maxlength: MAX_REVISION_BASE_TEXT_LENGTH,
      validate: {
        validator: (value: unknown) => typeof value === "string",
        message: "baseText phải là chuỗi ký tự.",
      },
    },
    baseHash: { type: String, required: true, trim: true, maxlength: 128 },
    docJson: { type: Schema.Types.Mixed, required: true },
    suggestions: {
      type: [WritingSuggestionSchema],
      default: [],
      validate: {
        validator: (value: IWritingSuggestion[]) =>
          Array.isArray(value) && value.length <= MAX_REVISION_SUGGESTIONS,
        message: `Số lượng đề xuất sửa không được vượt quá ${MAX_REVISION_SUGGESTIONS}.`,
      },
    },
    version: { type: Number, required: true, default: 1, min: 1 },
    publishedToStudent: { type: Boolean, required: true, default: false },
  },
  { timestamps: true, versionKey: false }
);

WritingRevisionSchema.index({ attemptId: 1, task: 1 }, { unique: true });
WritingRevisionSchema.index({ studentId: 1, attemptId: 1 });

export const WritingRevisionModel = model<IWritingRevision>(
  "WritingRevision",
  WritingRevisionSchema
);
