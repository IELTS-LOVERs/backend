import mongoose, { type Types } from "mongoose";

const { Schema, model } = mongoose;

export const DICTIONARY_DIRS = ["en-vi", "vi-en"] as const;
export type DictionaryDir = (typeof DICTIONARY_DIRS)[number];

export interface IDictionarySense {
  pos?: string;
  meaningVi?: string;
  meaningEn?: string;
  examples?: string[];
}

export interface IDictionaryIpa {
  uk?: string;
  us?: string;
}

export interface IDictionarySource {
  name: string;
  license: string;
}

export interface IDictionaryLexicon extends mongoose.Document {
  _id: Types.ObjectId;
  key: string;
  dir: DictionaryDir;
  headword: string;
  ipa?: IDictionaryIpa;
  senses: IDictionarySense[];
  synonyms: string[];
  antonyms: string[];
  forms: string[];
  lemmaKey?: string;
  source: IDictionarySource;
  createdAt: Date;
  updatedAt: Date;
}

const DictionarySenseSchema = new Schema<IDictionarySense>(
  {
    pos: { type: String, trim: true, maxlength: 60 },
    meaningVi: { type: String, trim: true, maxlength: 1000 },
    meaningEn: { type: String, trim: true, maxlength: 1000 },
    examples: { type: [String], default: undefined },
  },
  { _id: false }
);

const DictionaryIpaSchema = new Schema<IDictionaryIpa>(
  {
    uk: { type: String, trim: true, maxlength: 120 },
    us: { type: String, trim: true, maxlength: 120 },
  },
  { _id: false }
);

const DictionarySourceSchema = new Schema<IDictionarySource>(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    license: { type: String, required: true, trim: true, maxlength: 120 },
  },
  { _id: false }
);

const DictionaryLexiconSchema = new Schema<IDictionaryLexicon>(
  {
    key: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    dir: {
      type: String,
      enum: DICTIONARY_DIRS,
      required: true,
    },
    headword: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    ipa: {
      type: DictionaryIpaSchema,
      default: undefined,
    },
    senses: {
      type: [DictionarySenseSchema],
      default: [],
      validate: {
        validator: (arr: IDictionarySense[]) => arr.length <= 12,
        message: "Số lượng nghĩa tối đa là 12.",
      },
    },
    synonyms: {
      type: [String],
      default: [],
    },
    antonyms: {
      type: [String],
      default: [],
    },
    forms: {
      type: [String],
      default: [],
    },
    lemmaKey: {
      type: String,
      trim: true,
      maxlength: 200,
    },
    source: {
      type: DictionarySourceSchema,
      required: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

DictionaryLexiconSchema.index({ dir: 1, key: 1 }, { unique: true });
DictionaryLexiconSchema.index({ dir: 1, forms: 1 });

export const DictionaryLexiconModel = model<IDictionaryLexicon>(
  "DictionaryLexicon",
  DictionaryLexiconSchema
);
