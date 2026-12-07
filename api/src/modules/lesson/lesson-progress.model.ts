import mongoose, { type Types } from "mongoose";
import type { LessonStepKey } from "../../common/utils/lesson-steps.util.js";

const { Schema, model } = mongoose;

export const LESSON_STEP_KEYS = [
  "pre_vocabulary",
  "attempt",
  "dictation",
  "resources",
  "post_vocabulary",
] as const;

export interface ILessonLastCheck {
  correct: number;
  total: number;
  checkedAt: Date;
}

export interface ILessonProgress extends mongoose.Document {
  _id: Types.ObjectId;
  attemptId: Types.ObjectId;
  studentId: Types.ObjectId;
  examId: Types.ObjectId;
  currentStep: LessonStepKey;
  completedSteps: LessonStepKey[];
  dictation: {
    answers: Map<string, string>;
    lastCheck?: ILessonLastCheck;
  };
  postVocabulary: {
    answers: Map<string, string>;
    lastCheck?: ILessonLastCheck;
    summaryText?: string;
    summaryUsedCardIds?: Types.ObjectId[];
  };
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const LessonLastCheckSchema = new Schema<ILessonLastCheck>(
  {
    correct: { type: Number, required: true, min: 0 },
    total: { type: Number, required: true, min: 0 },
    checkedAt: { type: Date, required: true },
  },
  { _id: false }
);

const LessonProgressSchema = new Schema<ILessonProgress>(
  {
    attemptId: {
      type: Schema.Types.ObjectId,
      ref: "Attempt",
      required: true,
    },
    studentId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    examId: {
      type: Schema.Types.ObjectId,
      ref: "Exam",
      required: true,
    },
    currentStep: {
      type: String,
      enum: LESSON_STEP_KEYS,
      required: true,
      default: "attempt",
    },
    completedSteps: {
      type: [String],
      enum: LESSON_STEP_KEYS,
      default: [],
    },
    dictation: {
      answers: {
        type: Map,
        of: String,
        default: () => new Map(),
      },
      lastCheck: {
        type: LessonLastCheckSchema,
        default: undefined,
      },
    },
    postVocabulary: {
      answers: {
        type: Map,
        of: String,
        default: () => new Map(),
      },
      lastCheck: {
        type: LessonLastCheckSchema,
        default: undefined,
      },
      summaryText: {
        type: String,
        maxlength: 3000,
      },
      summaryUsedCardIds: {
        type: [Schema.Types.ObjectId],
        default: undefined,
      },
    },
    completedAt: {
      type: Date,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

LessonProgressSchema.index({ attemptId: 1 }, { unique: true });
LessonProgressSchema.index({ studentId: 1, updatedAt: -1 });

export const LessonProgressModel = model<ILessonProgress>(
  "LessonProgress",
  LessonProgressSchema
);
