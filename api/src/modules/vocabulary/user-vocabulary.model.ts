import mongoose, { type Types } from "mongoose";
import type { StoredVocabStatus } from "../../common/utils/sm2.util.js";
import {
  VOCABULARY_PART_OF_SPEECH,
  type VocabularyPartOfSpeech,
} from "../exams/exam.model.js";

const { Schema, model } = mongoose;

export const MAX_VOCABULARY_WORDS_PER_USER = 5000;
export const MAX_VOCABULARY_SOURCES = 20;
export const MAX_VOCABULARY_TAGS = 10;

export const VOCABULARY_SOURCE_TYPES = [
  "exam_card",
  "post_resources",
  "dictionary",
  "speaking_builder",
  "writing_collocation",
  "manual",
] as const;

export type VocabularySourceType = (typeof VOCABULARY_SOURCE_TYPES)[number];

export interface IVocabularySource {
  type: VocabularySourceType;
  examId?: Types.ObjectId;
  attemptId?: Types.ObjectId;
  cardId?: Types.ObjectId;
  at: Date;
}

export interface IVocabularySrsState {
  repetitions: number;
  interval: number;
  easeFactor: number;
  nextReviewAt: Date;
  lastReviewedAt?: Date | null;
  lapses: number;
}

export interface IUserVocabulary extends mongoose.Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  key: string;
  word: string;
  ipa?: string;
  partOfSpeech?: VocabularyPartOfSpeech;
  meaningVi: string;
  meaningEn?: string;
  examples: string[];
  contextSentence?: string;
  synonyms: string[];
  antonyms: string[];
  imageMediaId?: Types.ObjectId;
  audioMediaId?: Types.ObjectId;
  tags: string[];
  note?: string;
  sources: IVocabularySource[];
  srs: IVocabularySrsState;
  lastClientReviewedAt?: Date;
  status: StoredVocabStatus;
  archivedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const VocabularySourceSchema = new Schema<IVocabularySource>(
  {
    type: { type: String, enum: VOCABULARY_SOURCE_TYPES, required: true },
    examId: { type: Schema.Types.ObjectId, ref: "Exam" },
    attemptId: { type: Schema.Types.ObjectId, ref: "Attempt" },
    cardId: { type: Schema.Types.ObjectId },
    at: { type: Date, required: true, default: Date.now },
  },
  { _id: false }
);

const VocabularySrsSchema = new Schema<IVocabularySrsState>(
  {
    repetitions: { type: Number, required: true, default: 0, min: 0 },
    interval: { type: Number, required: true, default: 0, min: 0 },
    easeFactor: { type: Number, required: true, default: 2.5, min: 1.3 },
    nextReviewAt: { type: Date, required: true, default: Date.now },
    lastReviewedAt: { type: Date, default: null },
    lapses: { type: Number, required: true, default: 0, min: 0 },
  },
  { _id: false }
);

const UserVocabularySchema = new Schema<IUserVocabulary>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    key: { type: String, required: true, trim: true, maxlength: 140 },
    word: { type: String, required: true, trim: true, maxlength: 120 },
    ipa: { type: String, trim: true, maxlength: 120 },
    partOfSpeech: { type: String, enum: VOCABULARY_PART_OF_SPEECH },
    meaningVi: { type: String, required: true, trim: true, maxlength: 500 },
    meaningEn: { type: String, trim: true, maxlength: 500 },
    examples: { type: [String], default: [] },
    contextSentence: { type: String, trim: true, maxlength: 1000 },
    synonyms: { type: [String], default: [] },
    antonyms: { type: [String], default: [] },
    imageMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    audioMediaId: { type: Schema.Types.ObjectId, ref: "Media" },
    tags: { type: [String], default: [] },
    note: { type: String, trim: true, maxlength: 1000 },
    sources: { type: [VocabularySourceSchema], default: [] },
    srs: {
      type: VocabularySrsSchema,
      required: true,
      default: () => ({
        repetitions: 0,
        interval: 0,
        easeFactor: 2.5,
        nextReviewAt: new Date(),
        lastReviewedAt: null,
        lapses: 0,
      }),
    },
    lastClientReviewedAt: Date,
    status: {
      type: String,
      enum: ["new", "learning", "mastered"],
      default: "new",
      required: true,
    },
    archivedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

UserVocabularySchema.index({ userId: 1, key: 1 }, { unique: true });
UserVocabularySchema.index({ userId: 1, archivedAt: 1, "srs.nextReviewAt": 1 });
UserVocabularySchema.index({ userId: 1, status: 1 });
UserVocabularySchema.index({ userId: 1, tags: 1 });
UserVocabularySchema.index({ userId: 1, createdAt: -1 });
UserVocabularySchema.index({ audioMediaId: 1 }, { sparse: true });
UserVocabularySchema.index({ imageMediaId: 1 }, { sparse: true });

export const UserVocabularyModel = model<IUserVocabulary>(
  "UserVocabulary",
  UserVocabularySchema
);
