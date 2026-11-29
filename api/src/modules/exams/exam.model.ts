import mongoose, { type Types } from "mongoose";
import type { SkillType, QuestionGroupType } from "../questions/question.model.js";

const { Schema, model } = mongoose;

export type ExamStatus = "draft" | "published" | "closed";
export type ExamKind = "practice" | "mock";
export type ExamScoringMode = "band" | "raw";
export type BandConversionMode = "auto" | "custom";
export type ReadingTrainingType = "academic" | "general";

export interface IBandThreshold {
  minRaw: number;
  band: number;
}

export interface IBandConversion {
  mode: BandConversionMode;
  readingType: ReadingTrainingType;
  listeningThresholds?: IBandThreshold[];
  readingThresholds?: IBandThreshold[];
}

export const DEFAULT_BAND_CONVERSION: IBandConversion = {
  mode: "auto",
  readingType: "academic",
};

/** Opaque ProseMirror JSON stored in Mongo (`Schema.Types.Mixed`). */
export type RichDocValue = Record<string, unknown>;

export interface IQuestionItem {
  _id: Types.ObjectId;
  questionNumber: number;
  prompt: string;
  /** Rich-text JSON for the prompt; `prompt` stays as the plain-text fallback. */
  promptDoc?: RichDocValue;
  acceptedAnswers: string[];
  points: number;
  explanation?: string;
  mediaIds?: Types.ObjectId[];
}

export interface IQuestionGroup {
  _id: Types.ObjectId;
  groupType: QuestionGroupType;
  instructions: string;
  /** Rich-text JSON for the group instructions. */
  instructionsDoc?: RichDocValue;
  config: Record<string, unknown>;
  questions: IQuestionItem[];
}

export interface IExamSection {
  _id: Types.ObjectId;
  skill: SkillType;
  part: number;
  title?: string;
  instructions?: string;
  instructionsDoc?: RichDocValue;
  passageText?: string;
  passageDoc?: RichDocValue;
  transcript?: string;
  mediaIds?: Types.ObjectId[];
  questionGroups: IQuestionGroup[];
}

export interface IExamCurriculum {
  collectionName?: string; // "Cambridge IELTS 18"
  testNumber?: number;     // 1
  part?: number;           // 1..4 (map với section.part)
  orderIndex?: number;     // sort trong collection
}

export interface IExamVocabularyItem {
  _id?: Types.ObjectId;
  word: string;
  phonetic?: string;
  meaning: string;
  contextSentence?: string;
}

export interface IExamPostSubmissionResources {
  solutionVideoUrl?: string;
  solutionDocumentUrl?: string;
  solutionNotes?: string;
  vocabularyItems?: IExamVocabularyItem[];
}

export interface IExam extends mongoose.Document {
  difficulty?: "foundation" | "intermediate" | "advanced";
  targetBandRange?: { min: number; max: number };
  _id: Types.ObjectId;
  title: string;
  description?: string;
  bannerUrl?: string;
  kind: ExamKind;
  scoringMode: ExamScoringMode;
  bandConversion?: IBandConversion;
  /** When true candidates cannot select / highlight exam text. */
  disableTextSelection?: boolean;
  /** Optional single audio media track shared across all Listening parts (plays continuously). */
  listeningAudioMediaId?: Types.ObjectId;
  /** When true, only Premium students can access this exam in free practice catalog. */
  isPremium?: boolean;
  curriculum?: IExamCurriculum;
  postSubmissionResources?: IExamPostSubmissionResources;
  durationMinutes: number;
  sections: IExamSection[];
  status: ExamStatus;
  /**
   * Monotonic content version. Bumped only when the section tree (questions,
   * answers, passages, media, order) actually changes, so candidates currently
   * taking the exam know when to fetch new content.
   */
  contentRevision: number;
  openAt?: Date;
  closeAt?: Date;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  /** Deprecated alias for kind */
  type?: ExamKind;
}

const QuestionItemSchema = new Schema<IQuestionItem>(
  {
    questionNumber: { type: Number, required: true },
    prompt: { type: String, default: "" },
    promptDoc: { type: Schema.Types.Mixed },
    acceptedAnswers: [{ type: String, trim: true }],
    points: { type: Number, default: 1 },
    explanation: { type: String },
    mediaIds: [{ type: Schema.Types.ObjectId, ref: "Media" }],
  },
  { _id: true }
);

const QuestionGroupSchema = new Schema<IQuestionGroup>(
  {
    groupType: { type: String, required: true },
    instructions: { type: String, default: "" },
    instructionsDoc: { type: Schema.Types.Mixed },
    config: { type: Schema.Types.Mixed, default: {} },
    questions: [QuestionItemSchema],
  },
  { _id: true }
);

const ExamSectionSchema = new Schema<IExamSection>(
  {
    skill: { type: String, enum: ["listening", "reading", "writing"], required: true },
    part: { type: Number, required: true },
    title: { type: String, default: "" },
    instructions: { type: String },
    instructionsDoc: { type: Schema.Types.Mixed },
    passageText: { type: String },
    passageDoc: { type: Schema.Types.Mixed },
    transcript: { type: String },
    mediaIds: [{ type: Schema.Types.ObjectId, ref: "Media" }],
    questionGroups: [QuestionGroupSchema],
  },
  { _id: true }
);

const BandThresholdSchema = new Schema<IBandThreshold>(
  {
    minRaw: { type: Number, required: true, min: 0, max: 40 },
    band: { type: Number, required: true, min: 0, max: 9 },
  },
  { _id: false }
);

const BandConversionSchema = new Schema<IBandConversion>(
  {
    mode: { type: String, enum: ["auto", "custom"], default: "auto", required: true },
    readingType: {
      type: String,
      enum: ["academic", "general"],
      default: "academic",
      required: true,
    },
    listeningThresholds: { type: [BandThresholdSchema], default: undefined },
    readingThresholds: { type: [BandThresholdSchema], default: undefined },
  },
  { _id: false }
);

const ExamSchema = new Schema<IExam>(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    bannerUrl: { type: String, trim: true },
    kind: {
      type: String,
      enum: ["practice", "mock"],
      default: "mock",
      required: true,
      index: true,
    },
    scoringMode: {
      type: String,
      enum: ["band", "raw"],
      default: "band",
      required: true,
    },
    bandConversion: {
      type: BandConversionSchema,
      default: undefined,
    },
    disableTextSelection: {
      type: Boolean,
      default: false,
    },
    listeningAudioMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    isPremium: { type: Boolean, default: false },
    difficulty: { type: String, enum: ["foundation", "intermediate", "advanced"] },
    targetBandRange: new Schema({
      min: { type: Number, required: true, min: 0, max: 9 },
      max: { type: Number, required: true, min: 0, max: 9 },
    }, { _id: false }),
    curriculum: {
      collectionName: { type: String, trim: true, maxlength: 120 },
      testNumber: { type: Number, min: 1 },
      part: { type: Number, min: 1, max: 4 },
      orderIndex: { type: Number, min: 0 },
    },
    postSubmissionResources: {
      solutionVideoUrl: { type: String, trim: true, maxlength: 2048 },
      solutionDocumentUrl: { type: String, trim: true, maxlength: 2048 },
      solutionNotes: { type: String, maxlength: 5000 },
      vocabularyItems: [
        {
          word: { type: String, required: true, trim: true, maxlength: 120 },
          phonetic: { type: String, trim: true, maxlength: 120 },
          meaning: { type: String, required: true, trim: true, maxlength: 500 },
          contextSentence: { type: String, trim: true, maxlength: 1000 },
        },
      ],
    },
    durationMinutes: { type: Number, required: true, default: 60 },
    sections: [ExamSectionSchema],
    status: { type: String, enum: ["draft", "published", "closed"], default: "draft" },
    contentRevision: { type: Number, default: 0 },
    openAt: { type: Date },
    closeAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  {
    timestamps: true,
    versionKey: false,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Virtual for backwards compatibility with any remaining code reading .type
ExamSchema.virtual("type").get(function (this: IExam) {
  return this.kind ?? "mock";
});

ExamSchema.index({ status: 1, createdBy: 1 });
ExamSchema.index({ kind: 1, status: 1, createdBy: 1 });
ExamSchema.index({ createdBy: 1, createdAt: -1 });
ExamSchema.index({
  kind: 1,
  status: 1,
  "curriculum.collectionName": 1,
  "curriculum.orderIndex": 1,
});
ExamSchema.index({ openAt: 1, closeAt: 1 });

export const ExamModel = model<IExam>("Exam", ExamSchema);
