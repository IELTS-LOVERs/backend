import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export interface IDiscussionVote extends mongoose.Document {
  _id: Types.ObjectId;
  commentId: Types.ObjectId;
  userId: Types.ObjectId;
  createdAt: Date;
}

const DiscussionVoteSchema = new Schema<IDiscussionVote>(
  {
    commentId: {
      type: Schema.Types.ObjectId,
      ref: "DiscussionComment",
      required: true,
    },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    createdAt: { type: Date, default: Date.now, required: true },
  },
  { versionKey: false }
);

DiscussionVoteSchema.index({ commentId: 1, userId: 1 }, { unique: true });

export const DiscussionVoteModel = model<IDiscussionVote>(
  "DiscussionVote",
  DiscussionVoteSchema
);
