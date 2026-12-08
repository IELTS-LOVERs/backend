import path from "node:path";
import { fileURLToPath } from "node:url";
import type mongoose from "mongoose";
import { env } from "../config/env.js";
import { connectDB, disconnectDB } from "../config/database.js";
import { mediaKeyFromUrl, minioClient } from "../config/minio.js";
import { CollectionModel } from "../modules/collections/collection.model.js";
import { CourseLessonModel } from "../modules/courses/course-lesson.model.js";
import { CourseModel } from "../modules/courses/course.model.js";
import { ExamImportJobModel } from "../modules/exam-import/exam-import-job.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";
import { MediaModel } from "../modules/media/media.model.js";
import { QuestionModel } from "../modules/questions/question.model.js";
import { collectRichDocMediaIds } from "../modules/rich-text/rich-doc.validation.js";
import { SpeakingRecordingModel } from "../modules/speaking/speaking-recording.model.js";
import { UserModel } from "../modules/users/user.model.js";
import { UserVocabularyModel } from "../modules/vocabulary/user-vocabulary.model.js";

export const PENDING_MEDIA_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
export const FAILED_EXAM_IMPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DELETE_BATCH_SIZE = 500;

export interface ReferencedMedia {
  referencedIds: Set<string>;
  referencedKeys: Set<string>;
}

export interface CleanupBatchResult {
  matched: number;
  deleted: number;
  dryRun: boolean;
}

export interface CleanupRunResult {
  pending: CleanupBatchResult;
  staleSpeakingRecordings?: CleanupBatchResult;
  failedExamImportJobs?: CleanupBatchResult;
  orphans?: CleanupBatchResult;
}

function addId(target: Set<string>, value: unknown): void {
  if (!value) return;
  const str = typeof value === "string" ? value : String(value);
  if (str.length > 0) {
    target.add(str);
  }
}

function addKeyFromUrl(target: Set<string>, url: unknown): void {
  if (typeof url !== "string") return;
  const key = mediaKeyFromUrl(url);
  if (key) {
    target.add(key);
  }
}

export async function collectReferencedMedia(): Promise<ReferencedMedia> {
  const referencedIds = new Set<string>();
  const referencedKeys = new Set<string>();

  const userCursor = UserModel.find({ avatarMediaId: { $ne: null } })
    .select("avatarMediaId")
    .lean()
    .cursor();
  for await (const user of userCursor) {
    addId(referencedIds, (user as { avatarMediaId?: unknown }).avatarMediaId);
  }

  const questionCursor = QuestionModel.find({})
    .select(
      "richMediaIds questions.mediaIds questions.speakingSupport.sampleAnswerAudioMediaId config.imageMediaId config.introAudioMediaId"
    )
    .lean()
    .cursor();
  for await (const group of questionCursor) {
    const typed = group as {
      richMediaIds?: unknown[];
      config?: { imageMediaId?: unknown; introAudioMediaId?: unknown };
      questions?: Array<{
        mediaIds?: unknown[];
        speakingSupport?: { sampleAnswerAudioMediaId?: unknown };
      }>;
    };
    for (const id of typed.richMediaIds ?? []) {
      addId(referencedIds, id);
    }
    addId(referencedIds, typed.config?.imageMediaId);
    addId(referencedIds, typed.config?.introAudioMediaId);
    for (const q of typed.questions ?? []) {
      for (const mediaId of q.mediaIds ?? []) {
        addId(referencedIds, mediaId);
      }
      addId(referencedIds, q.speakingSupport?.sampleAnswerAudioMediaId);
    }
  }

  const examCursor = ExamModel.find({})
    .select(
      "richMediaIds listeningAudioMediaId bannerUrl postSubmissionResources.solutionVideoUrl postSubmissionResources.solutionDocumentUrl postSubmissionResources.solutionDocumentMediaId postSubmissionResources.vocabularyItems.audioMediaId postSubmissionResources.vocabularyItems.imageMediaId lessonContent.preVocabulary.introImageMediaId lessonContent.preVocabulary.cards.audioMediaId lessonContent.preVocabulary.cards.imageMediaId lessonContent.postVocabulary.imageMatching.items.imageMediaId sections.mediaIds sections.questionGroups.config.imageMediaId sections.questionGroups.config.sampleAnswerImageMediaId sections.questionGroups.config.introAudioMediaId sections.questionGroups.questions.mediaIds sections.questionGroups.questions.speakingSupport.sampleAnswerAudioMediaId"
    )
    .lean()
    .cursor();
  for await (const exam of examCursor) {
    const typed = exam as {
      richMediaIds?: unknown[];
      listeningAudioMediaId?: unknown;
      bannerUrl?: unknown;
      postSubmissionResources?: {
        solutionVideoUrl?: unknown;
        solutionDocumentUrl?: unknown;
        solutionDocumentMediaId?: unknown;
        vocabularyItems?: Array<{ audioMediaId?: unknown; imageMediaId?: unknown }>;
      };
      lessonContent?: {
        preVocabulary?: {
          introImageMediaId?: unknown;
          cards?: Array<{ audioMediaId?: unknown; imageMediaId?: unknown }>;
        };
        postVocabulary?: {
          imageMatching?: { items?: Array<{ imageMediaId?: unknown }> };
        };
      };
      sections?: Array<{
        mediaIds?: unknown[];
        questionGroups?: Array<{
          config?: {
            imageMediaId?: unknown;
            sampleAnswerImageMediaId?: unknown;
            introAudioMediaId?: unknown;
          };
          questions?: Array<{
            mediaIds?: unknown[];
            speakingSupport?: { sampleAnswerAudioMediaId?: unknown };
          }>;
        }>;
      }>;
    };
    for (const id of typed.richMediaIds ?? []) {
      addId(referencedIds, id);
    }
    addId(referencedIds, typed.listeningAudioMediaId);
    addKeyFromUrl(referencedKeys, typed.bannerUrl);
    addKeyFromUrl(referencedKeys, typed.postSubmissionResources?.solutionVideoUrl);
    addKeyFromUrl(referencedKeys, typed.postSubmissionResources?.solutionDocumentUrl);
    addId(referencedIds, typed.postSubmissionResources?.solutionDocumentMediaId);
    for (const item of typed.postSubmissionResources?.vocabularyItems ?? []) {
      addId(referencedIds, item.audioMediaId);
      addId(referencedIds, item.imageMediaId);
    }
    addId(referencedIds, typed.lessonContent?.preVocabulary?.introImageMediaId);
    for (const card of typed.lessonContent?.preVocabulary?.cards ?? []) {
      addId(referencedIds, card.audioMediaId);
      addId(referencedIds, card.imageMediaId);
    }
    for (const item of typed.lessonContent?.postVocabulary?.imageMatching?.items ?? []) {
      addId(referencedIds, item.imageMediaId);
    }

    for (const section of typed.sections ?? []) {
      for (const mediaId of section.mediaIds ?? []) {
        addId(referencedIds, mediaId);
      }
      for (const group of section.questionGroups ?? []) {
        addId(referencedIds, group.config?.imageMediaId);
        addId(referencedIds, group.config?.sampleAnswerImageMediaId);
        addId(referencedIds, group.config?.introAudioMediaId);
        for (const q of group.questions ?? []) {
          for (const mediaId of q.mediaIds ?? []) {
            addId(referencedIds, mediaId);
          }
          addId(referencedIds, q.speakingSupport?.sampleAnswerAudioMediaId);
        }
      }
    }
  }

  const collectionCursor = CollectionModel.find({
    bannerUrl: { $exists: true, $ne: null },
  })
    .select("bannerUrl")
    .lean()
    .cursor();
  for await (const col of collectionCursor) {
    addKeyFromUrl(referencedKeys, (col as { bannerUrl?: unknown }).bannerUrl);
  }

  const vocabCursor = UserVocabularyModel.find({
    $or: [{ audioMediaId: { $ne: null } }, { imageMediaId: { $ne: null } }],
  })
    .select("audioMediaId imageMediaId")
    .lean()
    .cursor();
  for await (const vocab of vocabCursor) {
    const typed = vocab as { audioMediaId?: unknown; imageMediaId?: unknown };
    addId(referencedIds, typed.audioMediaId);
    addId(referencedIds, typed.imageMediaId);
  }

  const speakingRecordingCursor = SpeakingRecordingModel.find({
    $or: [{ status: "uploaded" }, { isSelected: true }],
  })
    .select("mediaId")
    .lean()
    .cursor();
  for await (const rec of speakingRecordingCursor) {
    addId(referencedIds, (rec as { mediaId?: unknown }).mediaId);
  }

  const examImportCursor = ExamImportJobModel.find({
    status: { $ne: "committed" },
  })
    .select("source.mediaId source.mediaIds")
    .lean()
    .cursor();
  for await (const job of examImportCursor) {
    const typed = job as {
      source?: { mediaId?: unknown; mediaIds?: unknown[] };
    };
    addId(referencedIds, typed.source?.mediaId);
    for (const id of typed.source?.mediaIds ?? []) {
      addId(referencedIds, id);
    }
  }

  const courseCursor = CourseModel.find({
    $or: [{ coverMediaId: { $ne: null } }, { descriptionDoc: { $ne: null } }],
  })
    .select("coverMediaId descriptionDoc")
    .lean()
    .cursor();
  for await (const course of courseCursor) {
    const typed = course as { coverMediaId?: unknown; descriptionDoc?: unknown };
    addId(referencedIds, typed.coverMediaId);
    for (const id of collectRichDocMediaIds(typed.descriptionDoc)) {
      addId(referencedIds, id);
    }
  }

  const courseLessonCursor = CourseLessonModel.find({})
    .select("documents.mediaId summaryDoc")
    .lean()
    .cursor();
  for await (const lesson of courseLessonCursor) {
    const typed = lesson as {
      documents?: Array<{ mediaId?: unknown }>;
      summaryDoc?: unknown;
    };
    for (const doc of typed.documents ?? []) {
      addId(referencedIds, doc.mediaId);
    }
    for (const id of collectRichDocMediaIds(typed.summaryDoc)) {
      addId(referencedIds, id);
    }
  }

  return { referencedIds, referencedKeys };
}

async function deleteMediaBatch(
  items: Array<{ _id: mongoose.Types.ObjectId | string; key: string }>,
  dryRun: boolean,
  label: string
): Promise<number> {
  if (items.length === 0 || dryRun) {
    return 0;
  }

  const keys = items.map((item) => item.key);
  const ids = items.map((item) => item._id);

  try {
    await minioClient.removeObjects(env.MINIO_BUCKET, keys);
  } catch (err) {
    console.warn(`[cleanup-media] Cảnh báo khi dọn MinIO objects (${label}):`, err);
  }

  const deleteResult = await MediaModel.deleteMany({ _id: { $in: ids } });
  return deleteResult.deletedCount ?? 0;
}

export async function cleanupPendingMedia(options: {
  dryRun?: boolean;
  pendingTtlMs?: number;
  now?: number;
} = {}): Promise<CleanupBatchResult> {
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? Date.now();
  const pendingTtlMs = options.pendingTtlMs ?? PENDING_MEDIA_TTL_MS;
  const cutoff = new Date(now - pendingTtlMs);

  const staleMedia = await MediaModel.find({
    status: "pending",
    createdAt: { $lt: cutoff },
  })
    .select("_id key")
    .lean();

  if (staleMedia.length === 0) {
    console.log("[cleanup-media] Không có media pending cần dọn.");
    return { matched: 0, deleted: 0, dryRun };
  }

  let deleted = 0;
  for (let i = 0; i < staleMedia.length; i += DELETE_BATCH_SIZE) {
    const chunk = staleMedia.slice(i, i + DELETE_BATCH_SIZE);
    deleted += await deleteMediaBatch(chunk, dryRun, "pending");
  }

  if (dryRun) {
    console.log(
      `[cleanup-media] [dry-run] Sẽ dọn ${staleMedia.length} media pending quá 24h.`
    );
  } else {
    console.log(
      `[cleanup-media] Đã dọn ${deleted}/${staleMedia.length} media pending quá 24h.`
    );
  }

  return { matched: staleMedia.length, deleted, dryRun };
}

export async function cleanupOrphanMedia(options: {
  dryRun?: boolean;
  orphanGraceMs?: number;
  now?: number;
} = {}): Promise<CleanupBatchResult> {
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? Date.now();
  const orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
  const cutoff = new Date(now - orphanGraceMs);

  const { referencedIds, referencedKeys } = await collectReferencedMedia();

  const cursor = MediaModel.find({
    status: "confirmed",
    createdAt: { $lt: cutoff },
  })
    .select("_id key")
    .lean()
    .cursor();

  let matched = 0;
  let deleted = 0;
  let batch: Array<{ _id: mongoose.Types.ObjectId | string; key: string }> = [];

  for await (const media of cursor) {
    const typed = media as { _id: mongoose.Types.ObjectId | string; key: string };
    const idStr = String(typed._id);
    if (referencedIds.has(idStr) || referencedKeys.has(typed.key)) {
      continue;
    }

    matched += 1;
    batch.push(typed);

    if (batch.length >= DELETE_BATCH_SIZE) {
      deleted += await deleteMediaBatch(batch, dryRun, "orphans");
      batch = [];
    }
  }

  if (batch.length > 0) {
    deleted += await deleteMediaBatch(batch, dryRun, "orphans");
  }

  if (matched === 0) {
    console.log("[cleanup-media] Không có media orphan cần dọn.");
  } else if (dryRun) {
    console.log(
      `[cleanup-media] [dry-run] Sẽ dọn ${matched} media confirmed orphan.`
    );
  } else {
    console.log(
      `[cleanup-media] Đã dọn ${deleted}/${matched} media confirmed orphan.`
    );
  }

  return { matched, deleted, dryRun };
}

export async function cleanupStaleSpeakingRecordings(options: {
  dryRun?: boolean;
  pendingTtlMs?: number;
  now?: number;
} = {}): Promise<CleanupBatchResult> {
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? Date.now();
  const pendingTtlMs = options.pendingTtlMs ?? PENDING_MEDIA_TTL_MS;
  const cutoff = new Date(now - pendingTtlMs);

  const staleRecordings = await SpeakingRecordingModel.find({
    status: "pending",
    createdAt: { $lt: cutoff },
  })
    .select("_id")
    .lean();

  if (staleRecordings.length === 0) {
    return { matched: 0, deleted: 0, dryRun };
  }

  let deleted = 0;
  if (!dryRun) {
    const ids = staleRecordings.map((r) => r._id);
    const res = await SpeakingRecordingModel.deleteMany({ _id: { $in: ids } });
    deleted = res.deletedCount ?? 0;
  }

  return { matched: staleRecordings.length, deleted, dryRun };
}

export async function cleanupFailedExamImportJobs(options: {
  dryRun?: boolean;
  failedTtlMs?: number;
  now?: number;
} = {}): Promise<CleanupBatchResult> {
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? Date.now();
  const failedTtlMs = options.failedTtlMs ?? FAILED_EXAM_IMPORT_TTL_MS;
  const cutoff = new Date(now - failedTtlMs);

  const expiredJobs = await ExamImportJobModel.find({
    status: "failed",
    updatedAt: { $lt: cutoff },
  })
    .select("_id extracted.storageKey")
    .lean();

  if (expiredJobs.length === 0) {
    return { matched: 0, deleted: 0, dryRun };
  }

  let deleted = 0;
  if (!dryRun) {
    for (let i = 0; i < expiredJobs.length; i += DELETE_BATCH_SIZE) {
      const chunk = expiredJobs.slice(i, i + DELETE_BATCH_SIZE);
      const keys = chunk
        .map((j) => (j as { extracted?: { storageKey?: string } }).extracted?.storageKey)
        .filter((k): k is string => typeof k === "string" && k.length > 0);
      if (keys.length > 0) {
        try {
          await minioClient.removeObjects(env.MINIO_BUCKET, keys);
        } catch (err) {
          console.warn(
            "[cleanup-media] Cảnh báo khi dọn MinIO objects (exam_import_jobs):",
            err
          );
        }
      }
      const ids = chunk.map((j) => j._id);
      const res = await ExamImportJobModel.deleteMany({ _id: { $in: ids } });
      deleted += res.deletedCount ?? 0;
    }
  }

  return { matched: expiredJobs.length, deleted, dryRun };
}

export async function runCleanupMedia(options: {
  dryRun?: boolean;
  orphans?: boolean;
  orphanGraceMs?: number;
  pendingTtlMs?: number;
  failedImportTtlMs?: number;
  now?: number;
} = {}): Promise<CleanupRunResult> {
  const pending = await cleanupPendingMedia({
    dryRun: options.dryRun,
    pendingTtlMs: options.pendingTtlMs,
    now: options.now,
  });
  const staleSpeakingRecordings = await cleanupStaleSpeakingRecordings({
    dryRun: options.dryRun,
    pendingTtlMs: options.pendingTtlMs,
    now: options.now,
  });
  const failedExamImportJobs = await cleanupFailedExamImportJobs({
    dryRun: options.dryRun,
    failedTtlMs: options.failedImportTtlMs,
    now: options.now,
  });

  if (!options.orphans) {
    return { pending, staleSpeakingRecordings, failedExamImportJobs };
  }

  const orphans = await cleanupOrphanMedia({
    dryRun: options.dryRun,
    orphanGraceMs: options.orphanGraceMs,
    now: options.now,
  });

  return { pending, staleSpeakingRecordings, failedExamImportJobs, orphans };
}

async function main(): Promise<void> {
  const dryRun =
    process.argv.includes("--dry-run") ||
    process.argv.includes("--dryRun") ||
    process.env.npm_config_dry_run === "true";
  const orphans = process.argv.includes("--orphans");

  await connectDB();
  try {
    await runCleanupMedia({ dryRun, orphans });
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[cleanup-media] Thất bại:", error);
    process.exit(1);
  });
}
