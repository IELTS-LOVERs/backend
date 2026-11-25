import path from "node:path";
import { fileURLToPath } from "node:url";
import type mongoose from "mongoose";
import { env } from "../config/env.js";
import { connectDB, disconnectDB } from "../config/database.js";
import { mediaKeyFromUrl, minioClient } from "../config/minio.js";
import { CollectionModel } from "../modules/collections/collection.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";
import { MediaModel } from "../modules/media/media.model.js";
import { QuestionModel } from "../modules/questions/question.model.js";
import { UserModel } from "../modules/users/user.model.js";

export const PENDING_MEDIA_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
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
    .select("questions.mediaIds config.imageMediaId")
    .lean()
    .cursor();
  for await (const group of questionCursor) {
    const typed = group as {
      config?: { imageMediaId?: unknown };
      questions?: Array<{ mediaIds?: unknown[] }>;
    };
    addId(referencedIds, typed.config?.imageMediaId);
    for (const q of typed.questions ?? []) {
      for (const mediaId of q.mediaIds ?? []) {
        addId(referencedIds, mediaId);
      }
    }
  }

  const examCursor = ExamModel.find({})
    .select(
      "listeningAudioMediaId bannerUrl postSubmissionResources.solutionVideoUrl postSubmissionResources.solutionDocumentUrl sections.mediaIds sections.questionGroups.config.imageMediaId sections.questionGroups.questions.mediaIds"
    )
    .lean()
    .cursor();
  for await (const exam of examCursor) {
    const typed = exam as {
      listeningAudioMediaId?: unknown;
      bannerUrl?: unknown;
      postSubmissionResources?: {
        solutionVideoUrl?: unknown;
        solutionDocumentUrl?: unknown;
      };
      sections?: Array<{
        mediaIds?: unknown[];
        questionGroups?: Array<{
          config?: { imageMediaId?: unknown };
          questions?: Array<{ mediaIds?: unknown[] }>;
        }>;
      }>;
    };
    addId(referencedIds, typed.listeningAudioMediaId);
    addKeyFromUrl(referencedKeys, typed.bannerUrl);
    addKeyFromUrl(referencedKeys, typed.postSubmissionResources?.solutionVideoUrl);
    addKeyFromUrl(referencedKeys, typed.postSubmissionResources?.solutionDocumentUrl);

    for (const section of typed.sections ?? []) {
      for (const mediaId of section.mediaIds ?? []) {
        addId(referencedIds, mediaId);
      }
      for (const group of section.questionGroups ?? []) {
        addId(referencedIds, group.config?.imageMediaId);
        for (const q of group.questions ?? []) {
          for (const mediaId of q.mediaIds ?? []) {
            addId(referencedIds, mediaId);
          }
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

export async function runCleanupMedia(options: {
  dryRun?: boolean;
  orphans?: boolean;
  orphanGraceMs?: number;
  pendingTtlMs?: number;
  now?: number;
} = {}): Promise<CleanupRunResult> {
  const pending = await cleanupPendingMedia({
    dryRun: options.dryRun,
    pendingTtlMs: options.pendingTtlMs,
    now: options.now,
  });

  if (!options.orphans) {
    return { pending };
  }

  const orphans = await cleanupOrphanMedia({
    dryRun: options.dryRun,
    orphanGraceMs: options.orphanGraceMs,
    now: options.now,
  });

  return { pending, orphans };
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
