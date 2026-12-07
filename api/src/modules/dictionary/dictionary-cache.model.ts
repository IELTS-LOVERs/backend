import mongoose, { type Types } from "mongoose";
import { DICTIONARY_DIRS, type DictionaryDir } from "./dictionary-lexicon.model.js";

const { Schema, model } = mongoose;

export const DICTIONARY_CACHE_KINDS = ["word", "phrase"] as const;
export type DictionaryCacheKind = (typeof DICTIONARY_CACHE_KINDS)[number];

export const DICTIONARY_CACHE_SOURCES = ["lexicon", "free_dictionary_api", "ai"] as const;
export type DictionaryCacheSource = (typeof DICTIONARY_CACHE_SOURCES)[number];

export interface IDictionaryCache extends mongoose.Document {
  _id: Types.ObjectId;
  key: string;
  dir: DictionaryDir;
  kind: DictionaryCacheKind;
  contextHash?: string;
  source: DictionaryCacheSource;
  payload: unknown;
  hits: number;
  createdAt: Date;
  expiresAt?: Date;
}

const DictionaryCacheSchema = new Schema<IDictionaryCache>(
  {
    key: {
      type: String,
      required: true,
      trim: true,
      maxlength: 600,
    },
    dir: {
      type: String,
      enum: DICTIONARY_DIRS,
      required: true,
    },
    kind: {
      type: String,
      enum: DICTIONARY_CACHE_KINDS,
      required: true,
    },
    contextHash: {
      type: String,
      trim: true,
      maxlength: 16,
      default: "",
    },
    source: {
      type: String,
      enum: DICTIONARY_CACHE_SOURCES,
      required: true,
    },
    payload: {
      type: Schema.Types.Mixed,
      required: true,
    },
    hits: {
      type: Number,
      default: 1,
      min: 0,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      default: undefined,
    },
  },
  {
    timestamps: false,
    versionKey: false,
  }
);

DictionaryCacheSchema.index(
  { dir: 1, key: 1, kind: 1, contextHash: 1 },
  { unique: true }
);
DictionaryCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const DictionaryCacheModel = model<IDictionaryCache>(
  "DictionaryCache",
  DictionaryCacheSchema
);
