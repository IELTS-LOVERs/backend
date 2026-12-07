import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export interface WritingCriteria {
  cc: number;
  lr: number;
  gra: number;
}

export type Task1Criteria = WritingCriteria & { ta: number };
export type Task2Criteria = WritingCriteria & { tr: number };

export interface WritingCriteriaComments {
  cc?: string;
  lr?: string;
  gra?: string;
}

export type Task1CriteriaComments = WritingCriteriaComments & { ta?: string };
export type Task2CriteriaComments = WritingCriteriaComments & { tr?: string };

export const WRITING_ERROR_TAGS = [
  "missing_overview", "no_data_comparison", "under_length", "partial_prompt_addressed",
  "unclear_position", "weak_paragraphing", "mechanical_linkers", "unclear_referencing",
  "weak_topic_sentence", "word_repetition", "collocation_error", "informal_tone",
  "inaccurate_paraphrase", "run_on_sentence", "sva_tense_error",
  "limited_complex_structures", "punctuation_article_error",
] as const;

export interface ITaskGrade<
  T = Task1Criteria | Task2Criteria,
  C = Task1CriteriaComments | Task2CriteriaComments,
> {
  score: number;
  comment?: string;
  criteria?: T;
  criteriaComments?: C;
}

export interface IWritingReview extends mongoose.Document {
  _id: Types.ObjectId;
  attemptId: Types.ObjectId;
  studentId: Types.ObjectId;
  teacherId: Types.ObjectId;
  task1?: ITaskGrade<Task1Criteria, Task1CriteriaComments>;
  task2?: ITaskGrade<Task2Criteria, Task2CriteriaComments>;
  errorTags?: string[];
  gradedBy?: Types.ObjectId;
  gradedAt?: Date;
  overallWritingScore: number;
  generalFeedback?: string;
  createdAt: Date;
  updatedAt: Date;
}

const halfBandValidator = {
  validator: (value: number) => Number.isInteger(value * 2),
  message: "Điểm Writing phải theo bước 0.5.",
};

const bandField = { type: Number, required: true, min: 0, max: 9, validate: halfBandValidator };
const commonCriteria = { cc: bandField, lr: bandField, gra: bandField };
const task1CriteriaSchema = new Schema<Task1Criteria>({ ...commonCriteria, ta: bandField }, { _id: false });
const task2CriteriaSchema = new Schema<Task2Criteria>({ ...commonCriteria, tr: bandField }, { _id: false });

const criteriaCommentField = { type: String, maxlength: 2000 };
const commonCriteriaComments = {
  cc: criteriaCommentField,
  lr: criteriaCommentField,
  gra: criteriaCommentField,
};
const task1CriteriaCommentsSchema = new Schema<Task1CriteriaComments>(
  { ...commonCriteriaComments, ta: criteriaCommentField },
  { _id: false }
);
const task2CriteriaCommentsSchema = new Schema<Task2CriteriaComments>(
  { ...commonCriteriaComments, tr: criteriaCommentField },
  { _id: false }
);

const task1Schema = new Schema<ITaskGrade<Task1Criteria, Task1CriteriaComments>>(
  {
    score: bandField,
    comment: String,
    criteria: task1CriteriaSchema,
    criteriaComments: task1CriteriaCommentsSchema,
  },
  { _id: false }
);
const task2Schema = new Schema<ITaskGrade<Task2Criteria, Task2CriteriaComments>>(
  {
    score: bandField,
    comment: String,
    criteria: task2CriteriaSchema,
    criteriaComments: task2CriteriaCommentsSchema,
  },
  { _id: false }
);

const WritingReviewSchema = new Schema<IWritingReview>(
  {
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt", required: true },
    studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    teacherId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    task1: task1Schema,
    task2: task2Schema,
    errorTags: { type: [String], enum: WRITING_ERROR_TAGS, default: undefined },
    gradedBy: { type: Schema.Types.ObjectId, ref: "User" },
    gradedAt: Date,
    overallWritingScore: {
      type: Number,
      required: true,
      min: 0,
      max: 9.0,
      validate: halfBandValidator,
    },
    generalFeedback: { type: String },
  },
  { timestamps: true, versionKey: false }
);

WritingReviewSchema.pre("validate", function () {
  if (!this.task1 && !this.task2) {
    this.invalidate("task1", "Phải nhập điểm cho ít nhất một Task Writing.");
  }
});

WritingReviewSchema.index({ attemptId: 1 }, { unique: true });
WritingReviewSchema.index({ teacherId: 1 });
WritingReviewSchema.index({ studentId: 1 });
WritingReviewSchema.index({ studentId: 1, gradedAt: -1 });

export const WritingReviewModel = model<IWritingReview>(
  "WritingReview",
  WritingReviewSchema
);
