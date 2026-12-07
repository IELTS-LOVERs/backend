import mongoose, { type Types } from "mongoose";
import {
  SpeakingSupportSchema,
  type ISpeakingSupport,
  type QuestionGroupType,
  type SkillType,
} from "../questions/question.model.js";

export type { ISpeakingSupport };

const { Schema, model } = mongoose;

export type ExamStatus = "draft" | "published" | "closed";
export type ExamKind = "practice" | "mock";
export type ExamPurpose = "standard" | "placement";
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
  /** Rich-text JSON for the explanation; `explanation` stays as the plain-text fallback. */
  explanationDoc?: RichDocValue;
  mediaIds?: Types.ObjectId[];
  speakingSupport?: ISpeakingSupport;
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
  audioIntroEndSeconds?: number;
  mediaIds?: Types.ObjectId[];
  questionGroups: IQuestionGroup[];
}

export interface IPracticeFlow {
  swapStep3And4?: boolean;
  listeningIntroEndSeconds?: number;
}

export interface IDictationBlank {
  key: string;
  acceptedAnswers: string[];
}

export interface IDictationSegment {
  _id?: Types.ObjectId;
  sectionId: Types.ObjectId;
  order: number;
  speaker?: string;
  startSec: number;
  endSec: number;
  clozeText: string;
  blanks: IDictationBlank[];
}

export interface IImageMatchingItem {
  _id?: Types.ObjectId;
  cardId?: Types.ObjectId;
  imageMediaId: Types.ObjectId;
  acceptedAnswers: string[];
}

export interface IMiniReading {
  passageDoc?: RichDocValue;
  passageText?: string;
  questionGroups: IQuestionGroup[];
}

export interface ISummaryWritingTask {
  promptDoc?: RichDocValue;
  promptText: string;
  minWords: number;
  maxWords: number;
  outlineHints: string[];
  targetCardIds: Types.ObjectId[];
}

export interface ILessonPreVocabulary {
  introDoc?: RichDocValue;
  introText?: string;
  introImageMediaId?: Types.ObjectId;
  cards: IVocabularyCard[];
  warmupGroups?: IQuestionGroup[];
}

export interface ILessonPostVocabulary {
  imageMatching?: {
    showWordBank: boolean;
    items: IImageMatchingItem[];
  };
  miniReading?: IMiniReading;
  exerciseGroups?: IQuestionGroup[];
  summaryWriting?: ISummaryWritingTask;
}

export interface IWritingDiscipline {
  blockClipboard?: boolean;
  timeLimitMinutes?: number;
}

export interface IWritingCollocation {
  _id?: Types.ObjectId;
  phrase: string;
  meaningVi?: string;
  example?: string;
  topic?: string;
}

export interface IWritingSupport {
  collocations: IWritingCollocation[];
  outlineTips?: {
    task1?: string[];
    task2?: string[];
  };
}

export interface ILessonContent {
  preVocabulary?: ILessonPreVocabulary;
  dictation?: {
    segments: IDictationSegment[];
  };
  postVocabulary?: ILessonPostVocabulary;
  writingSupport?: IWritingSupport;
}

export interface IExamCurriculum {
  collectionName?: string; // "Cambridge IELTS 18"
  testNumber?: number;     // 1
  part?: number;           // 1..4 (map với section.part)
  orderIndex?: number;     // sort trong collection
}

export interface IExamStats {
  submittedAttemptCount: number;
  lastSubmittedAt?: Date;
}

export const VOCABULARY_PART_OF_SPEECH = [
  "noun",
  "verb",
  "adjective",
  "adverb",
  "phrase",
  "phrasal_verb",
  "idiom",
  "preposition",
  "conjunction",
  "other",
] as const;

export type VocabularyPartOfSpeech = (typeof VOCABULARY_PART_OF_SPEECH)[number];

export interface IExamVocabularyItem {
  _id?: Types.ObjectId;
  word: string;
  phonetic?: string;
  partOfSpeech?: VocabularyPartOfSpeech;
  meaning: string;
  meaningEn?: string;
  contextSentence?: string;
  examples?: string[];
  synonyms?: string[];
  antonyms?: string[];
  audioMediaId?: Types.ObjectId;
  imageMediaId?: Types.ObjectId;
}

export type IVocabularyCard = IExamVocabularyItem;

export interface IExamPostSubmissionResources {
  solutionVideoUrl?: string;
  solutionDocumentUrl?: string;
  solutionDocumentMediaId?: Types.ObjectId;
  solutionNotes?: string;
  solutionNotesDoc?: RichDocValue;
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
  purpose?: ExamPurpose;
  discussionEnabled?: boolean;
  scoringMode: ExamScoringMode;
  bandConversion?: IBandConversion;
  /** When true candidates cannot select / highlight exam text. */
  disableTextSelection?: boolean;
  /** Optional single audio media track shared across all Listening parts (plays continuously). */
  listeningAudioMediaId?: Types.ObjectId;
  /** When true, only Premium students can access this exam in free practice catalog. */
  isPremium?: boolean;
  curriculum?: IExamCurriculum;
  topicTags?: string[];
  stats?: IExamStats;
  writingDiscipline?: IWritingDiscipline;
  practiceFlow?: IPracticeFlow;
  lessonContent?: ILessonContent;
  postSubmissionResources?: IExamPostSubmissionResources;
  richMediaIds?: Types.ObjectId[];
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
    explanationDoc: { type: Schema.Types.Mixed },
    mediaIds: [{ type: Schema.Types.ObjectId, ref: "Media" }],
    speakingSupport: { type: SpeakingSupportSchema, default: undefined },
  },
  { _id: true }
);

export const VocabularyCardSchema = new Schema<IExamVocabularyItem>(
  {
    word: { type: String, required: true, trim: true, maxlength: 120 },
    phonetic: { type: String, trim: true, maxlength: 120 },
    partOfSpeech: { type: String, enum: VOCABULARY_PART_OF_SPEECH },
    meaning: { type: String, required: true, trim: true, maxlength: 500 },
    meaningEn: { type: String, trim: true, maxlength: 500 },
    contextSentence: { type: String, trim: true, maxlength: 1000 },
    examples: { type: [String], default: undefined },
    synonyms: { type: [String], default: undefined },
    antonyms: { type: [String], default: undefined },
    audioMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    imageMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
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
    skill: { type: String, enum: ["listening", "reading", "writing", "speaking"], required: true },
    part: { type: Number, required: true },
    title: { type: String, default: "" },
    instructions: { type: String },
    instructionsDoc: { type: Schema.Types.Mixed },
    passageText: { type: String },
    passageDoc: { type: Schema.Types.Mixed },
    transcript: { type: String },
    audioIntroEndSeconds: { type: Number, min: 0, max: 600 },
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

const PracticeFlowSchema = new Schema<IPracticeFlow>(
  {
    swapStep3And4: { type: Boolean, default: false },
    listeningIntroEndSeconds: { type: Number, min: 0, max: 600 },
  },
  { _id: false }
);

const DictationBlankSchema = new Schema<IDictationBlank>(
  {
    key: { type: String, required: true, trim: true, maxlength: 16 },
    acceptedAnswers: [{ type: String, trim: true }],
  },
  { _id: false }
);

const DictationSegmentSchema = new Schema<IDictationSegment>(
  {
    sectionId: { type: Schema.Types.ObjectId, required: true },
    order: { type: Number, required: true, min: 0 },
    speaker: { type: String, trim: true, maxlength: 40 },
    startSec: { type: Number, required: true, min: 0, max: 7200 },
    endSec: { type: Number, required: true, min: 0, max: 7200 },
    clozeText: { type: String, required: true, maxlength: 1000 },
    blanks: { type: [DictationBlankSchema], default: [] },
  },
  { _id: true }
);

const ImageMatchingItemSchema = new Schema<IImageMatchingItem>(
  {
    cardId: { type: Schema.Types.ObjectId },
    imageMediaId: { type: Schema.Types.ObjectId, ref: "Media", required: true },
    acceptedAnswers: [{ type: String, trim: true }],
  },
  { _id: true }
);

const ImageMatchingSchema = new Schema<NonNullable<ILessonPostVocabulary["imageMatching"]>>(
  {
    showWordBank: { type: Boolean, default: true },
    items: { type: [ImageMatchingItemSchema], default: [] },
  },
  { _id: false }
);

const MiniReadingSchema = new Schema<IMiniReading>(
  {
    passageDoc: { type: Schema.Types.Mixed },
    passageText: { type: String, maxlength: 20000 },
    questionGroups: { type: [QuestionGroupSchema], default: [] },
  },
  { _id: false }
);

const SummaryWritingTaskSchema = new Schema<ISummaryWritingTask>(
  {
    promptDoc: { type: Schema.Types.Mixed },
    promptText: { type: String, default: "", maxlength: 2000 },
    minWords: { type: Number, default: 100, min: 30, max: 300 },
    maxWords: { type: Number, default: 120, min: 30, max: 400 },
    outlineHints: { type: [String], default: [] },
    targetCardIds: { type: [Schema.Types.ObjectId], default: [] },
  },
  { _id: false }
);

const LessonPreVocabularySchema = new Schema<ILessonPreVocabulary>(
  {
    introDoc: { type: Schema.Types.Mixed },
    introText: { type: String, maxlength: 20000 },
    introImageMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    cards: { type: [VocabularyCardSchema], default: [] },
    warmupGroups: { type: [QuestionGroupSchema], default: undefined },
  },
  { _id: false }
);

const LessonDictationSchema = new Schema<NonNullable<ILessonContent["dictation"]>>(
  {
    segments: { type: [DictationSegmentSchema], default: [] },
  },
  { _id: false }
);

const LessonPostVocabularySchema = new Schema<ILessonPostVocabulary>(
  {
    imageMatching: { type: ImageMatchingSchema, default: undefined },
    miniReading: { type: MiniReadingSchema, default: undefined },
    exerciseGroups: { type: [QuestionGroupSchema], default: undefined },
    summaryWriting: { type: SummaryWritingTaskSchema, default: undefined },
  },
  { _id: false }
);

const WritingCollocationSchema = new Schema<IWritingCollocation>(
  {
    phrase: { type: String, required: true, trim: true, maxlength: 120 },
    meaningVi: { type: String, trim: true, maxlength: 300 },
    example: { type: String, trim: true, maxlength: 300 },
    topic: { type: String, trim: true, maxlength: 40 },
  },
  { _id: true }
);

const WritingSupportSchema = new Schema<IWritingSupport>(
  {
    collocations: { type: [WritingCollocationSchema], default: [] },
    outlineTips: {
      type: new Schema(
        {
          task1: { type: [String], default: undefined },
          task2: { type: [String], default: undefined },
        },
        { _id: false }
      ),
      default: undefined,
    },
  },
  { _id: false }
);

const WritingDisciplineSchema = new Schema<IWritingDiscipline>(
  {
    blockClipboard: { type: Boolean },
    timeLimitMinutes: { type: Number, min: 5, max: 120 },
  },
  { _id: false }
);

const LessonContentSchema = new Schema<ILessonContent>(
  {
    preVocabulary: { type: LessonPreVocabularySchema, default: undefined },
    dictation: { type: LessonDictationSchema, default: undefined },
    postVocabulary: { type: LessonPostVocabularySchema, default: undefined },
    writingSupport: { type: WritingSupportSchema, default: undefined },
  },
  { _id: false }
);

const ExamStatsSchema = new Schema<IExamStats>(
  {
    submittedAttemptCount: { type: Number, default: 0, min: 0 },
    lastSubmittedAt: { type: Date },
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
    purpose: {
      type: String,
      enum: ["standard", "placement"],
      default: "standard",
    },
    discussionEnabled: {
      type: Boolean,
      default: true,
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
    topicTags: { type: [String], default: undefined },
    stats: { type: ExamStatsSchema, default: undefined },
    writingDiscipline: { type: WritingDisciplineSchema, default: undefined },
    practiceFlow: {
      type: PracticeFlowSchema,
      default: undefined,
    },
    lessonContent: {
      type: LessonContentSchema,
      default: undefined,
    },
    postSubmissionResources: {
      solutionVideoUrl: { type: String, trim: true, maxlength: 2048 },
      solutionDocumentUrl: { type: String, trim: true, maxlength: 2048 },
      solutionDocumentMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
      solutionNotes: { type: String, maxlength: 5000 },
      solutionNotesDoc: { type: Schema.Types.Mixed },
      vocabularyItems: [VocabularyCardSchema],
    },
    richMediaIds: { type: [Schema.Types.ObjectId], ref: "Media", default: undefined },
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
ExamSchema.index({ "curriculum.collectionName": 1, "curriculum.orderIndex": 1 });
ExamSchema.index({ openAt: 1, closeAt: 1 });
ExamSchema.index({ richMediaIds: 1 });
ExamSchema.index({ kind: 1, status: 1, topicTags: 1 });
ExamSchema.index({ kind: 1, status: 1, "stats.submittedAttemptCount": -1 });
ExamSchema.index({ purpose: 1, status: 1, createdAt: -1 });

export const ExamModel = model<IExam>("Exam", ExamSchema);
