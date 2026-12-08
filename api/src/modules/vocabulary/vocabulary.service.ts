import mongoose, { type Types } from "mongoose";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { normalizeLexeme } from "../../common/utils/lexeme.util.js";
import { extractMediaId } from "../../common/utils/media.util.js";
import { assertAttemptScoreVisible } from "../../common/utils/score-visibility.util.js";
import {
  createInitialSrsState,
  deriveStoredVocabStatus,
  deriveVocabStatus,
  previewNextIntervals,
  sm2Next,
  type NextIntervalsMap,
  type SrsState,
  type VocabStatus,
} from "../../common/utils/sm2.util.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import {
  ExamModel,
  type IExam,
  type IExamVocabularyItem,
  type VocabularyPartOfSpeech,
} from "../exams/exam.model.js";
import { resolveMediaUrlsByIds } from "../media/media.service.js";
import {
  addDays,
  toVnDateKey,
  vnDayEndUtc,
  vnDayStartUtc,
} from "../practice/vn-date.util.js";
import {
  MAX_VOCABULARY_SOURCES,
  MAX_VOCABULARY_TAGS,
  MAX_VOCABULARY_WORDS_PER_USER,
  UserVocabularyModel,
  type IUserVocabulary,
  type IVocabularySource,
  type VocabularySourceType,
} from "./user-vocabulary.model.js";
import { VocabularyReviewLogModel } from "./vocabulary-review-log.model.js";
import type {
  BulkSaveVocabularyBody,
  ExistsVocabularyQuery,
  ListVocabularyQuery,
  ReviewQueueQuery,
  ReviewVocabularyBody,
  SaveVocabularyBody,
  UpdateVocabularyBody,
} from "./vocabulary.validation.js";

const NEW_CARDS_PER_DAY = 10;
const REVIEW_FUTURE_TOLERANCE_MS = 5 * 60_000;
const REVIEW_PAST_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export interface VocabularyActor {
  id: string;
  role: string;
}

export interface VocabularySourceDto {
  type: VocabularySourceType;
  examId?: string;
  attemptId?: string;
  cardId?: string;
  at: Date;
}

export interface VocabularyItemDto {
  id: string;
  userId: string;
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
  imageMediaId?: string;
  audioMediaId?: string;
  imageUrl: string | null;
  audioUrl: string | null;
  tags: string[];
  note?: string;
  sources: VocabularySourceDto[];
  srs: SrsState;
  status: VocabStatus;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VocabularyStatsDto {
  total: number;
  mastered: number;
  dueToday: number;
  newCount: number;
  learning: number;
  streakDays: number;
}

type VocabDocLike = Pick<
  IUserVocabulary,
  | "_id"
  | "userId"
  | "key"
  | "word"
  | "ipa"
  | "partOfSpeech"
  | "meaningVi"
  | "meaningEn"
  | "examples"
  | "contextSentence"
  | "synonyms"
  | "antonyms"
  | "imageMediaId"
  | "audioMediaId"
  | "tags"
  | "note"
  | "sources"
  | "srs"
  | "status"
  | "archivedAt"
  | "createdAt"
  | "updatedAt"
>;

interface NormalizedVocabDraft {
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
  source: IVocabularySource;
}

function isMongoDuplicateError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === 11000
  );
}

function mergeTags(existing: string[] = [], incoming: string[] = []): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const raw of [...existing, ...incoming]) {
    const clean = raw.trim().toLowerCase().slice(0, 30);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    merged.push(clean);
    if (merged.length >= MAX_VOCABULARY_TAGS) break;
  }

  return merged;
}

function sourceFingerprint(src: IVocabularySource): string {
  return [
    src.type,
    src.examId ? src.examId.toString() : "",
    src.attemptId ? src.attemptId.toString() : "",
    src.cardId ? src.cardId.toString() : "",
  ].join("|");
}

function mergeSources(
  existing: IVocabularySource[] = [],
  incoming: IVocabularySource
): IVocabularySource[] {
  const byKey = new Map<string, IVocabularySource>();

  for (const src of existing) {
    byKey.set(sourceFingerprint(src), src);
  }
  byKey.set(sourceFingerprint(incoming), incoming);

  return Array.from(byKey.values())
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, MAX_VOCABULARY_SOURCES);
}

function collectMediaIdsFromDocs(docs: VocabDocLike[]): string[] {
  const ids: string[] = [];
  for (const doc of docs) {
    const imgId = extractMediaId(doc.imageMediaId);
    const audId = extractMediaId(doc.audioMediaId);
    if (imgId) ids.push(imgId);
    if (audId) ids.push(audId);
  }
  return ids;
}

function serializeVocabularyItem(
  doc: VocabDocLike,
  urlMap: Map<string, string>
): VocabularyItemDto {
  const imageMediaId = extractMediaId(doc.imageMediaId) || undefined;
  const audioMediaId = extractMediaId(doc.audioMediaId) || undefined;
  const srs: SrsState = {
    repetitions: doc.srs.repetitions,
    interval: doc.srs.interval,
    easeFactor: doc.srs.easeFactor,
    nextReviewAt: new Date(doc.srs.nextReviewAt),
    lastReviewedAt: doc.srs.lastReviewedAt ? new Date(doc.srs.lastReviewedAt) : null,
    lapses: doc.srs.lapses,
  };

  return {
    id: doc._id.toString(),
    userId: doc.userId.toString(),
    key: doc.key,
    word: doc.word,
    ...(doc.ipa ? { ipa: doc.ipa } : {}),
    ...(doc.partOfSpeech ? { partOfSpeech: doc.partOfSpeech } : {}),
    meaningVi: doc.meaningVi,
    ...(doc.meaningEn ? { meaningEn: doc.meaningEn } : {}),
    examples: doc.examples ?? [],
    ...(doc.contextSentence ? { contextSentence: doc.contextSentence } : {}),
    synonyms: doc.synonyms ?? [],
    antonyms: doc.antonyms ?? [],
    ...(imageMediaId ? { imageMediaId } : {}),
    ...(audioMediaId ? { audioMediaId } : {}),
    imageUrl: imageMediaId ? (urlMap.get(imageMediaId) ?? null) : null,
    audioUrl: audioMediaId ? (urlMap.get(audioMediaId) ?? null) : null,
    tags: doc.tags ?? [],
    ...(doc.note ? { note: doc.note } : {}),
    sources: (doc.sources ?? []).map((src) => ({
      type: src.type,
      ...(src.examId ? { examId: src.examId.toString() } : {}),
      ...(src.attemptId ? { attemptId: src.attemptId.toString() } : {}),
      ...(src.cardId ? { cardId: src.cardId.toString() } : {}),
      at: new Date(src.at),
    })),
    srs,
    status: deriveVocabStatus(srs, doc.archivedAt),
    archivedAt: doc.archivedAt ? new Date(doc.archivedAt) : null,
    createdAt: new Date(doc.createdAt),
    updatedAt: new Date(doc.updatedAt),
  };
}

async function serializeMany(docs: VocabDocLike[]): Promise<VocabularyItemDto[]> {
  if (docs.length === 0) return [];
  const mediaIds = collectMediaIdsFromDocs(docs);
  const urlMap =
    mediaIds.length > 0 ? await resolveMediaUrlsByIds(mediaIds) : new Map<string, string>();
  return docs.map((doc) => serializeVocabularyItem(doc, urlMap));
}

async function serializeOne(doc: VocabDocLike): Promise<VocabularyItemDto> {
  const [item] = await serializeMany([doc]);
  return item!;
}

async function verifyPublishedExamAndPostResourcesAccess(
  source: {
    type: "exam_card" | "post_resources";
    examId: string;
    attemptId?: string;
  },
  actor: VocabularyActor
): Promise<IExam> {
  const exam = (await ExamModel.findById(source.examId).lean()) as IExam | null;
  if (!exam) {
    throw new NotFoundError("Đề thi không tồn tại.");
  }

  if (exam.status !== "published") {
    throw new BadRequestError("EXAM_NOT_PUBLISHED", "Đề thi chưa được xuất bản.");
  }

  if (source.type === "post_resources") {
    const userObjectId = new mongoose.Types.ObjectId(actor.id);
    const examObjectId = new mongoose.Types.ObjectId(source.examId);

    const attempt = source.attemptId
      ? await AttemptModel.findById(source.attemptId)
          .populate({ path: "assignmentId", select: "showScoreAfterSubmit" })
          .lean()
      : await AttemptModel.findOne({
          studentId: userObjectId,
          examId: examObjectId,
          status: { $in: ["submitted", "expired"] },
        })
          .sort({ submittedAt: -1, updatedAt: -1 })
          .populate({ path: "assignmentId", select: "showScoreAfterSubmit" })
          .lean();

    if (!attempt) {
      if (source.attemptId) {
        throw new NotFoundError("Bài làm không tồn tại.");
      }
      throw new BadRequestError(
        "EXAM_NOT_SUBMITTED",
        "Bạn cần nộp bài thi trước khi lưu từ vựng sau nộp."
      );
    }

    const attemptStudentId =
      (attempt.studentId as unknown as { _id?: Types.ObjectId })?._id?.toString() ??
      attempt.studentId?.toString();
    if (attemptStudentId !== actor.id) {
      throw new ForbiddenError(
        "ATTEMPT_NOT_OWNED",
        "Học sinh không có quyền truy cập bài làm này."
      );
    }

    const attemptExamId =
      (attempt.examId as unknown as { _id?: Types.ObjectId })?._id?.toString() ??
      attempt.examId?.toString();
    if (attemptExamId !== source.examId) {
      throw new BadRequestError("VALIDATION_ERROR", "Bài làm không thuộc đề thi này.");
    }

    if (attempt.status !== "submitted" && attempt.status !== "expired") {
      throw new BadRequestError("EXAM_NOT_SUBMITTED", "Bài thi chưa được nộp.");
    }

    await assertAttemptScoreVisible(
      { ...attempt, examId: exam },
      actor
    );
  }

  return exam;
}

function findCardInExam(
  exam: IExam,
  sourceType: "exam_card" | "post_resources",
  cardId: string
): IExamVocabularyItem | undefined {
  const preCards = exam.lessonContent?.preVocabulary?.cards ?? [];
  const postCards = exam.postSubmissionResources?.vocabularyItems ?? [];

  if (sourceType === "exam_card") {
    return preCards.find((c) => c._id?.toString() === cardId);
  }

  return (
    postCards.find((c) => c._id?.toString() === cardId) ??
    preCards.find((c) => c._id?.toString() === cardId)
  );
}

function buildDraftFromExamCard(
  card: IExamVocabularyItem,
  source: {
    type: "exam_card" | "post_resources";
    examId: string;
    cardId: string;
    attemptId?: string;
  },
  opts: { tags?: string[]; contextSentence?: string; now: Date }
): NormalizedVocabDraft {
  const key = normalizeLexeme(card.word);
  if (!key) {
    throw new BadRequestError("VALIDATION_ERROR", "Từ vựng trên thẻ không hợp lệ.");
  }

  const toObjectId = (raw: unknown): Types.ObjectId | undefined => {
    const id = extractMediaId(raw);
    return /^[0-9a-fA-F]{24}$/.test(id)
      ? new mongoose.Types.ObjectId(id)
      : undefined;
  };

  return {
    key,
    word: card.word.trim().slice(0, 120),
    ...(card.phonetic ? { ipa: card.phonetic.trim().slice(0, 120) } : {}),
    ...(card.partOfSpeech ? { partOfSpeech: card.partOfSpeech } : {}),
    meaningVi: card.meaning.trim().slice(0, 500),
    ...(card.meaningEn ? { meaningEn: card.meaningEn.trim().slice(0, 500) } : {}),
    examples: (card.examples ?? []).slice(0, 5).map((e) => e.trim().slice(0, 300)).filter(Boolean),
    ...(opts.contextSentence || card.contextSentence
      ? {
          contextSentence: (opts.contextSentence ?? card.contextSentence ?? "")
            .trim()
            .slice(0, 1000),
        }
      : {}),
    synonyms: (card.synonyms ?? []).slice(0, 10).map((s) => s.trim()).filter(Boolean),
    antonyms: (card.antonyms ?? []).slice(0, 10).map((a) => a.trim()).filter(Boolean),
    imageMediaId: toObjectId(card.imageMediaId),
    audioMediaId: toObjectId(card.audioMediaId),
    tags: mergeTags([], opts.tags ?? []),
    source: {
      type: source.type,
      examId: new mongoose.Types.ObjectId(source.examId),
      ...(source.attemptId
        ? { attemptId: new mongoose.Types.ObjectId(source.attemptId) }
        : {}),
      cardId: new mongoose.Types.ObjectId(source.cardId),
      at: opts.now,
    },
  };
}

async function upsertVocabularyDraft(
  userId: string,
  draft: NormalizedVocabDraft,
  now: Date
): Promise<{ doc: VocabDocLike; created: boolean }> {
  const userObjectId = new mongoose.Types.ObjectId(userId);

  const mergeIntoExisting = async (
    existing: IUserVocabulary
  ): Promise<{ doc: VocabDocLike; created: boolean }> => {
    existing.tags = mergeTags(existing.tags, draft.tags);
    existing.sources = mergeSources(existing.sources, draft.source);
    await existing.save();
    return { doc: existing, created: false };
  };

  const existing = await UserVocabularyModel.findOne({
    userId: userObjectId,
    key: draft.key,
  });

  if (existing) {
    return mergeIntoExisting(existing);
  }

  const totalCount = await UserVocabularyModel.countDocuments({
    userId: userObjectId,
  });
  if (totalCount >= MAX_VOCABULARY_WORDS_PER_USER) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Sổ từ vựng đã đầy (tối đa 5.000 từ). Vui lòng lưu trữ hoặc xóa bớt từ cũ."
    );
  }

  try {
    const createdDoc = await UserVocabularyModel.create({
      userId: userObjectId,
      key: draft.key,
      word: draft.word,
      ...(draft.ipa ? { ipa: draft.ipa } : {}),
      ...(draft.partOfSpeech ? { partOfSpeech: draft.partOfSpeech } : {}),
      meaningVi: draft.meaningVi,
      ...(draft.meaningEn ? { meaningEn: draft.meaningEn } : {}),
      examples: draft.examples,
      ...(draft.contextSentence ? { contextSentence: draft.contextSentence } : {}),
      synonyms: draft.synonyms,
      antonyms: draft.antonyms,
      ...(draft.imageMediaId ? { imageMediaId: draft.imageMediaId } : {}),
      ...(draft.audioMediaId ? { audioMediaId: draft.audioMediaId } : {}),
      tags: draft.tags,
      ...(draft.note ? { note: draft.note } : {}),
      sources: [draft.source],
      srs: createInitialSrsState(now),
      status: "new",
      archivedAt: null,
    });
    return { doc: createdDoc, created: true };
  } catch (err) {
    if (isMongoDuplicateError(err)) {
      const raced = await UserVocabularyModel.findOne({
        userId: userObjectId,
        key: draft.key,
      });
      if (raced) {
        return mergeIntoExisting(raced);
      }
    }
    throw err;
  }
}

export async function saveVocabulary(
  actor: VocabularyActor,
  body: SaveVocabularyBody
): Promise<{ item: VocabularyItemDto; created: boolean }> {
  const now = new Date();
  let draft: NormalizedVocabDraft;

  if (!("word" in body)) {
    const exam = await verifyPublishedExamAndPostResourcesAccess(
      body.source,
      actor
    );
    const card = findCardInExam(exam, body.source.type, body.source.cardId);
    if (!card) {
      throw new NotFoundError("Thẻ từ vựng không tồn tại trong đề thi.");
    }
    draft = buildDraftFromExamCard(card, body.source, {
      tags: body.tags,
      contextSentence: body.contextSentence,
      now,
    });
  } else {
    const key = normalizeLexeme(body.word);
    if (!key) {
      throw new BadRequestError("VALIDATION_ERROR", "Từ vựng không hợp lệ.");
    }
    draft = {
      key,
      word: body.word.trim(),
      ...(body.ipa ? { ipa: body.ipa } : {}),
      ...(body.partOfSpeech ? { partOfSpeech: body.partOfSpeech } : {}),
      meaningVi: body.meaningVi.trim(),
      ...(body.meaningEn ? { meaningEn: body.meaningEn } : {}),
      examples: body.examples ?? [],
      ...(body.contextSentence ? { contextSentence: body.contextSentence } : {}),
      synonyms: body.synonyms ?? [],
      antonyms: body.antonyms ?? [],
      tags: mergeTags([], body.tags ?? []),
      ...(body.note ? { note: body.note } : {}),
      source: {
        type: body.source.type,
        ...(body.source.examId
          ? { examId: new mongoose.Types.ObjectId(body.source.examId) }
          : {}),
        ...(body.source.attemptId
          ? { attemptId: new mongoose.Types.ObjectId(body.source.attemptId) }
          : {}),
        at: now,
      },
    };
  }

  const { doc, created } = await upsertVocabularyDraft(actor.id, draft, now);
  return {
    item: await serializeOne(doc),
    created,
  };
}

export async function bulkSaveVocabulary(
  actor: VocabularyActor,
  body: BulkSaveVocabularyBody
): Promise<{ created: number; existed: number }> {
  const now = new Date();
  const exam = await verifyPublishedExamAndPostResourcesAccess(
    body.source,
    actor
  );

  const uniqueCardIds = Array.from(new Set(body.cardIds));
  const drafts: NormalizedVocabDraft[] = [];

  for (const cardId of uniqueCardIds) {
    const card = findCardInExam(exam, body.source.type, cardId);
    if (!card) {
      throw new NotFoundError(`Thẻ từ vựng (${cardId}) không tồn tại trong đề thi.`);
    }
    drafts.push(
      buildDraftFromExamCard(
        card,
        {
          type: body.source.type,
          examId: body.source.examId,
          cardId,
          ...(body.source.attemptId ? { attemptId: body.source.attemptId } : {}),
        },
        { now }
      )
    );
  }

  let created = 0;
  let existed = 0;
  for (const draft of drafts) {
    const res = await upsertVocabularyDraft(actor.id, draft, now);
    if (res.created) {
      created += 1;
    } else {
      existed += 1;
    }
  }

  return { created, existed };
}

export async function listVocabulary(
  userId: string,
  query: ListVocabularyQuery
): Promise<{
  items: VocabularyItemDto[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}> {
  const now = new Date();
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const filter: Record<string, unknown> = {
    userId: userObjectId,
  };

  if (query.status === "archived") {
    filter.archivedAt = { $ne: null };
  } else if (query.status === "due") {
    const vnDayEnd = vnDayEndUtc(toVnDateKey(now));
    filter.archivedAt = null;
    filter["srs.nextReviewAt"] = { $lte: vnDayEnd };
  } else if (
    query.status === "new" ||
    query.status === "learning" ||
    query.status === "mastered"
  ) {
    filter.archivedAt = null;
    filter.status = query.status;
  }

  if (query.tag?.trim()) {
    filter.tags = query.tag.trim().toLowerCase();
  }

  if (query.search?.trim()) {
    const regex = new RegExp(escapeRegExp(query.search.trim()), "i");
    filter.$or = [
      { word: regex },
      { meaningVi: regex },
      { meaningEn: regex },
      { tags: regex },
    ];
  }

  const sortSpec: Record<string, 1 | -1> =
    query.sort === "next_review"
      ? { "srs.nextReviewAt": 1, _id: 1 }
      : query.sort === "alpha"
        ? { key: 1, _id: 1 }
        : { createdAt: -1, _id: -1 };

  const page = Math.max(1, query.page ?? 1);
  const limit = Math.min(Math.max(1, query.limit ?? 20), 100);
  const skip = (page - 1) * limit;

  const [docs, total] = await Promise.all([
    UserVocabularyModel.find(filter)
      .sort(sortSpec)
      .skip(skip)
      .limit(limit)
      .lean() as unknown as Promise<VocabDocLike[]>,
    UserVocabularyModel.countDocuments(filter),
  ]);

  const items = await serializeMany(docs);

  return {
    items,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function getVocabularyStats(
  userId: string
): Promise<VocabularyStatsDto> {
  const now = new Date();
  const todayKey = toVnDateKey(now);
  const vnDayEnd = vnDayEndUtc(todayKey);
  const userObjectId = new mongoose.Types.ObjectId(userId);

  const [total, mastered, dueToday, newCount, learning, reviewLogs] =
    await Promise.all([
      UserVocabularyModel.countDocuments({
        userId: userObjectId,
        archivedAt: null,
      }),
      UserVocabularyModel.countDocuments({
        userId: userObjectId,
        archivedAt: null,
        status: "mastered",
      }),
      UserVocabularyModel.countDocuments({
        userId: userObjectId,
        archivedAt: null,
        "srs.nextReviewAt": { $lte: vnDayEnd },
      }),
      UserVocabularyModel.countDocuments({
        userId: userObjectId,
        archivedAt: null,
        status: "new",
      }),
      UserVocabularyModel.countDocuments({
        userId: userObjectId,
        archivedAt: null,
        status: "learning",
      }),
      VocabularyReviewLogModel.find({ userId: userObjectId })
        .select("reviewedAt")
        .lean() as unknown as Promise<Array<{ reviewedAt: Date }>>,
    ]);

  const activeDays = new Set<string>();
  for (const log of reviewLogs) {
    if (log.reviewedAt) {
      activeDays.add(toVnDateKey(new Date(log.reviewedAt)));
    }
  }

  let streakDays = 0;
  let cursor: string | null = null;
  const yesterdayKey = addDays(todayKey, -1);

  if (activeDays.has(todayKey)) {
    cursor = todayKey;
  } else if (activeDays.has(yesterdayKey)) {
    cursor = yesterdayKey;
  }

  while (cursor && activeDays.has(cursor)) {
    streakDays += 1;
    cursor = addDays(cursor, -1);
  }

  return {
    total,
    mastered,
    dueToday,
    newCount,
    learning,
    streakDays,
  };
}

export async function getVocabularyTags(
  userId: string
): Promise<{ items: Array<{ tag: string; count: number }> }> {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const rows = (await UserVocabularyModel.aggregate([
    { $match: { userId: userObjectId } },
    { $unwind: "$tags" },
    { $group: { _id: "$tags", count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 100 },
    { $project: { _id: 0, tag: "$_id", count: 1 } },
  ])) as Array<{ tag: string; count: number }>;

  return { items: rows };
}

export async function checkVocabularyExists(
  userId: string,
  query: ExistsVocabularyQuery
): Promise<{ saved: string[] }> {
  const normalizedKeys = Array.from(
    new Set(
      (query.keys ?? "")
        .split(",")
        .map((token) => normalizeLexeme(token))
        .filter(Boolean)
    )
  );

  if (normalizedKeys.length === 0) {
    return { saved: [] };
  }

  const userObjectId = new mongoose.Types.ObjectId(userId);
  const docs = (await UserVocabularyModel.find({
    userId: userObjectId,
    key: { $in: normalizedKeys },
  })
    .select("key")
    .lean()) as Array<{ key: string }>;

  const savedSet = new Set(docs.map((doc) => doc.key));
  return {
    saved: normalizedKeys.filter((k) => savedSet.has(k)),
  };
}

export async function getVocabularyReviewQueue(
  userId: string,
  query: ReviewQueueQuery
): Promise<{
  items: VocabularyItemDto[];
  dueRemaining: number;
  newRemaining: number;
}> {
  const now = new Date();
  const todayKey = toVnDateKey(now);
  const vnDayStart = vnDayStartUtc(todayKey);
  const vnDayEnd = vnDayEndUtc(todayKey);
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const limit = Math.min(Math.max(1, query.limit ?? 20), 50);

  const dueFilter: Record<string, unknown> = {
    userId: userObjectId,
    archivedAt: null,
    "srs.nextReviewAt": { $lte: vnDayEnd },
    $or: [{ status: { $ne: "new" } }, { "srs.lastReviewedAt": { $ne: null } }],
  };

  const newFilter: Record<string, unknown> = {
    userId: userObjectId,
    archivedAt: null,
    status: "new",
    "srs.lastReviewedAt": null,
  };

  const [dueTotal, availableNewCount, introducedTodayCount, dueDocs] =
    await Promise.all([
      UserVocabularyModel.countDocuments(dueFilter),
      UserVocabularyModel.countDocuments(newFilter),
      VocabularyReviewLogModel.countDocuments({
        userId: userObjectId,
        reviewedAt: { $gte: vnDayStart, $lte: vnDayEnd },
        "prev.interval": 0,
      }),
      UserVocabularyModel.find(dueFilter)
        .sort({ "srs.nextReviewAt": 1, _id: 1 })
        .limit(limit)
        .lean() as unknown as Promise<VocabDocLike[]>,
    ]);

  const newQuotaRemaining = Math.max(0, NEW_CARDS_PER_DAY - introducedTodayCount);
  const newAvailableToday = Math.min(availableNewCount, newQuotaRemaining);
  const slotsForNew = Math.max(0, limit - dueDocs.length);
  const newFetchLimit = Math.min(slotsForNew, newAvailableToday);

  const newDocs =
    newFetchLimit > 0
      ? ((await UserVocabularyModel.find(newFilter)
          .sort({ createdAt: 1, _id: 1 })
          .limit(newFetchLimit)
          .lean()) as unknown as VocabDocLike[])
      : [];

  const items = await serializeMany([...dueDocs, ...newDocs]);

  return {
    items,
    dueRemaining: Math.max(0, dueTotal - dueDocs.length),
    newRemaining: Math.max(0, newAvailableToday - newDocs.length),
  };
}

export async function reviewVocabulary(
  userId: string,
  vocabId: string,
  body: ReviewVocabularyBody
): Promise<{ item: VocabularyItemDto; nextIntervals: NextIntervalsMap }> {
  const now = new Date();
  const clientReviewedAt = new Date(body.reviewedAt);
  const deltaMs = clientReviewedAt.getTime() - now.getTime();

  if (
    !Number.isFinite(clientReviewedAt.getTime()) ||
    deltaMs > REVIEW_FUTURE_TOLERANCE_MS ||
    deltaMs < -REVIEW_PAST_MAX_AGE_MS
  ) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Thời gian ôn tập (reviewedAt) nằm ngoài khoảng cho phép."
    );
  }

  const userObjectId = new mongoose.Types.ObjectId(userId);
  const vocabObjectId = new mongoose.Types.ObjectId(vocabId);

  const vocab = (await UserVocabularyModel.findOne({
    _id: vocabObjectId,
    userId: userObjectId,
  }).lean()) as VocabDocLike | null;

  if (!vocab) {
    throw new NotFoundError("Từ vựng không tồn tại.");
  }

  const existingLog = await VocabularyReviewLogModel.findOne({
    userId: userObjectId,
    clientReviewId: body.clientReviewId,
  }).lean();

  if (existingLog) {
    const currentSrs: SrsState = {
      repetitions: vocab.srs.repetitions,
      interval: vocab.srs.interval,
      easeFactor: vocab.srs.easeFactor,
      nextReviewAt: new Date(vocab.srs.nextReviewAt),
      lastReviewedAt: vocab.srs.lastReviewedAt
        ? new Date(vocab.srs.lastReviewedAt)
        : null,
      lapses: vocab.srs.lapses,
    };
    return {
      item: await serializeOne(vocab),
      nextIntervals: previewNextIntervals(currentSrs, now),
    };
  }

  const currentSrs: SrsState = {
    repetitions: vocab.srs.repetitions,
    interval: vocab.srs.interval,
    easeFactor: vocab.srs.easeFactor,
    nextReviewAt: new Date(vocab.srs.nextReviewAt),
    lastReviewedAt: vocab.srs.lastReviewedAt
      ? new Date(vocab.srs.lastReviewedAt)
      : null,
    lapses: vocab.srs.lapses,
  };

  const prev = {
    interval: currentSrs.interval,
    easeFactor: currentSrs.easeFactor,
    repetitions: currentSrs.repetitions,
  };

  const nextSrs = sm2Next(currentSrs, body.quality, now);
  const nextStatus = deriveStoredVocabStatus(nextSrs);

  try {
    await VocabularyReviewLogModel.create({
      userId: userObjectId,
      vocabularyId: vocab._id,
      quality: body.quality,
      reviewedAt: clientReviewedAt,
      prev,
      next: {
        interval: nextSrs.interval,
        easeFactor: nextSrs.easeFactor,
        repetitions: nextSrs.repetitions,
      },
      clientReviewId: body.clientReviewId,
    });
  } catch (err) {
    if (isMongoDuplicateError(err)) {
      const latest = (await UserVocabularyModel.findOne({
        _id: vocabObjectId,
        userId: userObjectId,
      }).lean()) as VocabDocLike | null;
      const target = latest ?? vocab;
      const targetSrs: SrsState = {
        repetitions: target.srs.repetitions,
        interval: target.srs.interval,
        easeFactor: target.srs.easeFactor,
        nextReviewAt: new Date(target.srs.nextReviewAt),
        lastReviewedAt: target.srs.lastReviewedAt
          ? new Date(target.srs.lastReviewedAt)
          : null,
        lapses: target.srs.lapses,
      };
      return {
        item: await serializeOne(target),
        nextIntervals: previewNextIntervals(targetSrs, now),
      };
    }
    throw err;
  }

  const updated = (await UserVocabularyModel.findOneAndUpdate(
    { _id: vocabObjectId, userId: userObjectId },
    {
      $set: {
        srs: nextSrs,
        status: nextStatus,
      },
    },
    { returnDocument: "after" }
  ).lean()) as VocabDocLike | null;

  const finalDoc = updated ?? { ...vocab, srs: nextSrs, status: nextStatus };

  return {
    item: await serializeOne(finalDoc),
    nextIntervals: previewNextIntervals(nextSrs, now),
  };
}

export async function updateVocabulary(
  userId: string,
  vocabId: string,
  body: UpdateVocabularyBody
): Promise<{ item: VocabularyItemDto }> {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const vocabObjectId = new mongoose.Types.ObjectId(vocabId);

  const setFields: Record<string, unknown> = {};
  const unsetFields: Record<string, 1> = {};

  if (body.meaningVi !== undefined) {
    setFields.meaningVi = body.meaningVi.trim();
  }
  if (body.examples !== undefined) {
    setFields.examples = body.examples;
  }
  if (body.tags !== undefined) {
    setFields.tags = mergeTags([], body.tags);
  }
  if (body.note !== undefined) {
    if (body.note === null || body.note.trim() === "") {
      unsetFields.note = 1;
    } else {
      setFields.note = body.note.trim();
    }
  }
  if (body.archived !== undefined) {
    setFields.archivedAt = body.archived ? new Date() : null;
  }

  const updatePayload: Record<string, unknown> = {};
  if (Object.keys(setFields).length > 0) updatePayload.$set = setFields;
  if (Object.keys(unsetFields).length > 0) updatePayload.$unset = unsetFields;

  const updated = (
    Object.keys(updatePayload).length > 0
      ? await UserVocabularyModel.findOneAndUpdate(
          { _id: vocabObjectId, userId: userObjectId },
          updatePayload,
          { returnDocument: "after" }
        ).lean()
      : await UserVocabularyModel.findOne({
          _id: vocabObjectId,
          userId: userObjectId,
        }).lean()
  ) as VocabDocLike | null;

  if (!updated) {
    throw new NotFoundError("Từ vựng không tồn tại.");
  }

  return {
    item: await serializeOne(updated),
  };
}

export async function deleteVocabulary(
  userId: string,
  vocabId: string
): Promise<{ message: string }> {
  const deleted = await UserVocabularyModel.findOneAndDelete({
    _id: new mongoose.Types.ObjectId(vocabId),
    userId: new mongoose.Types.ObjectId(userId),
  });

  if (!deleted) {
    throw new NotFoundError("Từ vựng không tồn tại.");
  }

  return { message: "Đã xóa từ khỏi sổ." };
}
