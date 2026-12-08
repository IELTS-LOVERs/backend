import mongoose, { type Types } from "mongoose";
import type { RichDocValue } from "../exams/exam.model.js";
import type { UserRole } from "../users/user.model.js";

const { Schema, model } = mongoose;

export type DiscussionCommentStatus = "visible" | "hidden" | "deleted";

export interface IDiscussionModeration {
  by: Types.ObjectId;
  at: Date;
  reason: string;
}

export interface IDiscussionComment extends mongoose.Document {
  _id: Types.ObjectId;
  examId?: Types.ObjectId;
  courseLessonId?: Types.ObjectId;
  rootId: Types.ObjectId | null;
  replyToUserId?: Types.ObjectId;
  authorId: Types.ObjectId;
  authorRole: UserRole;
  body: string;
  bodyDoc?: RichDocValue;
  questionNumber?: number;
  isSpoiler: boolean;
  upvoteCount: number;
  replyCount: number;
  reportCount: number;
  reportedBy?: Types.ObjectId[];
  isPinned: boolean;
  pinnedBy?: Types.ObjectId;
  pinnedAt?: Date;
  status: DiscussionCommentStatus;
  moderation?: IDiscussionModeration;
  editedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const DiscussionModerationSchema = new Schema<IDiscussionModeration>(
  {
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, required: true, default: Date.now },
    reason: { type: String, required: true, trim: true, maxlength: 300 },
  },
  { _id: false }
);

const DiscussionCommentSchema = new Schema<IDiscussionComment>(
  {
    examId: { type: Schema.Types.ObjectId, ref: "Exam", required: false },
    courseLessonId: {
      type: Schema.Types.ObjectId,
      ref: "CourseLesson",
      required: false,
    },
    rootId: {
      type: Schema.Types.ObjectId,
      ref: "DiscussionComment",
      default: null,
    },
    replyToUserId: { type: Schema.Types.ObjectId, ref: "User" },
    authorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    authorRole: {
      type: String,
      enum: ["student", "teacher", "admin"],
      required: true,
    },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    bodyDoc: { type: Schema.Types.Mixed },
    questionNumber: { type: Number, min: 1, max: 200 },
    isSpoiler: { type: Boolean, default: false, required: true },
    upvoteCount: { type: Number, default: 0, min: 0 },
    replyCount: { type: Number, default: 0, min: 0 },
    reportCount: { type: Number, default: 0, min: 0 },
    reportedBy: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: undefined },
    isPinned: { type: Boolean, default: false, required: true },
    pinnedBy: { type: Schema.Types.ObjectId, ref: "User" },
    pinnedAt: { type: Date },
    status: {
      type: String,
      enum: ["visible", "hidden", "deleted"],
      default: "visible",
      required: true,
    },
    moderation: { type: DiscussionModerationSchema, default: undefined },
    editedAt: { type: Date },
  },
  { timestamps: true, versionKey: false }
);

DiscussionCommentSchema.pre("validate", function () {
  const hasExam = Boolean(this.examId);
  const hasCourseLesson = Boolean(this.courseLessonId);
  if (hasExam === hasCourseLesson) {
    this.invalidate(
      "examId",
      "Bình luận phải gắn với đúng một examId hoặc một courseLessonId."
    );
  }
});

DiscussionCommentSchema.index({
  examId: 1,
  rootId: 1,
  isPinned: -1,
  upvoteCount: -1,
  createdAt: -1,
});
DiscussionCommentSchema.index({ examId: 1, isPinned: -1, createdAt: -1 });
DiscussionCommentSchema.index({ examId: 1, upvoteCount: -1 });
DiscussionCommentSchema.index({
  courseLessonId: 1,
  rootId: 1,
  isPinned: -1,
  upvoteCount: -1,
  createdAt: -1,
});
DiscussionCommentSchema.index({ courseLessonId: 1, isPinned: -1, createdAt: -1 });
DiscussionCommentSchema.index({ courseLessonId: 1, status: 1, replyCount: 1 });
DiscussionCommentSchema.index({ rootId: 1, createdAt: 1 });
DiscussionCommentSchema.index({ authorId: 1, createdAt: -1 });
DiscussionCommentSchema.index({ examId: 1, status: 1, replyCount: 1 });

export const DiscussionCommentModel = model<IDiscussionComment>(
  "DiscussionComment",
  DiscussionCommentSchema
);
