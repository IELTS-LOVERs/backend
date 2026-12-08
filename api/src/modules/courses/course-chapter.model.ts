import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export interface ICourseChapter extends mongoose.Document {
  _id: Types.ObjectId;
  courseId: Types.ObjectId;
  title: string;
  summary?: string;
  order: number;
  createdAt: Date;
  updatedAt: Date;
}

const CourseChapterSchema = new Schema<ICourseChapter>(
  {
    courseId: { type: Schema.Types.ObjectId, ref: "Course", required: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    summary: { type: String, trim: true, maxlength: 500 },
    order: { type: Number, default: 0, min: 0, required: true },
  },
  { timestamps: true, versionKey: false }
);

CourseChapterSchema.index({ courseId: 1, order: 1 });

export const CourseChapterModel = model<ICourseChapter>(
  "CourseChapter",
  CourseChapterSchema
);
