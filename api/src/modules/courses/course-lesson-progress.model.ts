import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export interface ICourseLessonProgress extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  courseId: Types.ObjectId;
  lessonId: Types.ObjectId;
  watchedSec: number;
  maxWatchedSec: number;
  videoCompleted: boolean;
  practiceSubmitted: boolean;
  personalNote?: string;
  completedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CourseLessonProgressSchema = new Schema<ICourseLessonProgress>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    courseId: { type: Schema.Types.ObjectId, ref: "Course", required: true },
    lessonId: { type: Schema.Types.ObjectId, ref: "CourseLesson", required: true },
    watchedSec: { type: Number, default: 0, min: 0 },
    maxWatchedSec: { type: Number, default: 0, min: 0 },
    videoCompleted: { type: Boolean, default: false, required: true },
    practiceSubmitted: { type: Boolean, default: false, required: true },
    personalNote: { type: String, trim: true, maxlength: 5000 },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

CourseLessonProgressSchema.index({ userId: 1, lessonId: 1 }, { unique: true });
CourseLessonProgressSchema.index({ userId: 1, courseId: 1 });

export const CourseLessonProgressModel = model<ICourseLessonProgress>(
  "CourseLessonProgress",
  CourseLessonProgressSchema
);
