import mongoose, { type Types } from "mongoose";
import type { RichDocValue } from "../exams/exam.model.js";

const { Schema, model } = mongoose;

export type CourseVideoProvider = "youtube" | "vimeo";
export type CourseDocumentCategory = "class_material" | "homework" | "slide";
export type CourseLessonStatus = "draft" | "published";

export interface ICourseLessonVideo {
  provider: CourseVideoProvider;
  sourceUrl: string;
  videoId: string;
  durationSec?: number;
  completionThresholdPct: number;
}

export interface ICourseLessonDocument {
  _id: Types.ObjectId;
  title: string;
  category: CourseDocumentCategory;
  mediaId: Types.ObjectId;
  pageCount?: number;
}

export interface ICourseLesson extends mongoose.Document {
  _id: Types.ObjectId;
  courseId: Types.ObjectId;
  chapterId: Types.ObjectId;
  title: string;
  order: number;
  isFreePreview: boolean;
  video?: ICourseLessonVideo;
  documents: ICourseLessonDocument[];
  practiceExamId?: Types.ObjectId;
  requirePracticeSubmit: boolean;
  summaryDoc?: RichDocValue;
  richMediaIds?: Types.ObjectId[];
  summaryText?: string;
  status: CourseLessonStatus;
  createdAt: Date;
  updatedAt: Date;
}

const CourseLessonVideoSchema = new Schema<ICourseLessonVideo>(
  {
    provider: {
      type: String,
      enum: ["youtube", "vimeo"],
      required: true,
    },
    sourceUrl: { type: String, required: true, trim: true, maxlength: 500 },
    videoId: { type: String, required: true, trim: true, maxlength: 100 },
    durationSec: { type: Number, min: 0 },
    completionThresholdPct: {
      type: Number,
      default: 80,
      min: 50,
      max: 95,
      required: true,
    },
  },
  { _id: false }
);

const CourseLessonDocumentSchema = new Schema<ICourseLessonDocument>(
  {
    title: { type: String, required: true, trim: true, maxlength: 160 },
    category: {
      type: String,
      enum: ["class_material", "homework", "slide"],
      default: "class_material",
      required: true,
    },
    mediaId: { type: Schema.Types.ObjectId, ref: "Media", required: true },
    pageCount: { type: Number, min: 1 },
  },
  { _id: true }
);

const CourseLessonSchema = new Schema<ICourseLesson>(
  {
    courseId: { type: Schema.Types.ObjectId, ref: "Course", required: true },
    chapterId: { type: Schema.Types.ObjectId, ref: "CourseChapter", required: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    order: { type: Number, default: 0, min: 0, required: true },
    isFreePreview: { type: Boolean, default: false, required: true },
    video: { type: CourseLessonVideoSchema, default: undefined },
    documents: { type: [CourseLessonDocumentSchema], default: [] },
    practiceExamId: { type: Schema.Types.ObjectId, ref: "Exam" },
    requirePracticeSubmit: { type: Boolean, default: false, required: true },
    summaryDoc: { type: Schema.Types.Mixed, default: undefined },
    richMediaIds: { type: [Schema.Types.ObjectId], default: undefined },
    summaryText: { type: String, trim: true, maxlength: 20_000 },
    status: {
      type: String,
      enum: ["draft", "published"],
      default: "published",
      required: true,
    },
  },
  { timestamps: true, versionKey: false }
);

CourseLessonSchema.index({ courseId: 1, chapterId: 1, order: 1 });
CourseLessonSchema.index({ "documents.mediaId": 1 }, { sparse: true });
CourseLessonSchema.index({ practiceExamId: 1 }, { sparse: true });
CourseLessonSchema.index({ richMediaIds: 1 }, { sparse: true });

export const CourseLessonModel = model<ICourseLesson>(
  "CourseLesson",
  CourseLessonSchema
);
