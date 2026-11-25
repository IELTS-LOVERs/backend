import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import {
  minioClient,
  minioPresignClient,
  presignGetObject,
  publicObjectUrl,
} from "../../config/minio.js";
import { logger } from "../../common/utils/logger.js";
import { ExamModel } from "../exams/exam.model.js";
import { QuestionModel } from "../questions/question.model.js";
import { MediaModel, type MediaType } from "./media.model.js";
import type {
  ListMediaQuery,
  PresignAvatarUploadBody,
  PresignUploadBody,
} from "./media.validation.js";

export const PRESIGN_EXPIRES_IN_SECONDS = 15 * 60;

/** TTL for media-library preview URLs, used only when the bucket is private. */
const MEDIA_GET_URL_EXPIRES_IN_SECONDS = 15 * 60;

export interface PresignedUploadResult {
  mediaId: string;
  uploadUrl: string;
  publicUrl: string;
  expiresInSeconds: number;
}

export interface ConfirmUploadResult {
  id: string;
  status: "confirmed";
}

export interface MediaListItem {
  id: string;
  bucket: string;
  key: string;
  originalName: string;
  mimeType: string;
  size: number;
  type: MediaType;
  status: "pending" | "confirmed";
  url: string;
  uploadedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListMediaResult {
  items: MediaListItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Keeps only safe filename characters, collapsing the rest into a dash. */
export function sanitizeFilename(filename: string): string {
  return filename.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

/** Builds a unique S3 key: uploads/{type}/{YYYY}/{MM}/{uuid}_{cleanFilename}. */
export function buildMediaObjectKey(
  type: MediaType,
  filename: string,
  date: Date = new Date()
): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");

  return `uploads/${type}/${year}/${month}/${randomUUID()}_${sanitizeFilename(filename)}`;
}

/** Builds a unique S3 key for a user's profile avatar: avatars/{userId}/{uuid}_{cleanFilename}. */
export function buildAvatarObjectKey(userId: string, filename: string): string {
  return `avatars/${userId}/${randomUUID()}_${sanitizeFilename(filename)}`;
}

async function signAndCreateMediaRecord(params: {
  key: string;
  filename: string;
  mimeType: string;
  size: number;
  type: MediaType;
  userId: string;
}): Promise<PresignedUploadResult> {
  // The DB insert and URL signing are independent. Running them together saves
  // one round-trip before the browser can start the actual file upload.
  const [media, uploadUrl] = await Promise.all([
    MediaModel.create({
      bucket: env.MINIO_BUCKET,
      key: params.key,
      originalName: params.filename,
      mimeType: params.mimeType,
      size: params.size,
      type: params.type,
      uploadedBy: new mongoose.Types.ObjectId(params.userId),
    }),
    // I-2: the upload URL is used by the BROWSER, so it must be signed against
    // the client-reachable endpoint (minioPresignClient), not the internal one.
    minioPresignClient.presignedPutObject(
      env.MINIO_BUCKET,
      params.key,
      PRESIGN_EXPIRES_IN_SECONDS
    ),
  ]);

  logger.info("media.presigned", {
    mediaId: media._id.toString(),
    userId: params.userId,
    key: params.key,
  });

  return {
    mediaId: media._id.toString(),
    uploadUrl,
    // Permanent public URL: this value gets persisted (exam.bannerUrl, …), so it
    // must not be a presigned URL that expires minutes after upload.
    publicUrl: publicObjectUrl(params.key)!,
    expiresInSeconds: PRESIGN_EXPIRES_IN_SECONDS,
  };
}

export async function createPresignedUpload(
  data: PresignUploadBody,
  userId: string
): Promise<PresignedUploadResult> {
  const key = buildMediaObjectKey(data.type, data.filename);
  return signAndCreateMediaRecord({
    key,
    filename: data.filename,
    mimeType: data.mimeType,
    size: data.size,
    type: data.type,
    userId,
  });
}

export async function createAvatarPresignedUpload(
  data: PresignAvatarUploadBody,
  userId: string
): Promise<PresignedUploadResult> {
  const key = buildAvatarObjectKey(userId, data.filename);
  return signAndCreateMediaRecord({
    key,
    filename: data.filename,
    mimeType: data.mimeType,
    size: data.size,
    type: "image",
    userId,
  });
}

export async function resolveMediaKeyUrl(key: string): Promise<string> {
  if (env.MINIO_BUCKET_POLICY === "private") {
    return (
      (await presignGetObject(key, MEDIA_GET_URL_EXPIRES_IN_SECONDS)) ??
      publicObjectUrl(key)!
    );
  }
  return publicObjectUrl(key)!;
}

/** Batch-resolves confirmed Media ObjectIds into public or short-lived presigned URLs. */
export async function resolveMediaUrlsByIds(
  mediaIds: string[]
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(
    new Set(mediaIds.filter((id) => /^[0-9a-fA-F]{24}$/.test(id)))
  );
  const urlMap = new Map<string, string>();
  if (uniqueIds.length === 0) return urlMap;

  const query = MediaModel.find({
    _id: { $in: uniqueIds.map((id) => new mongoose.Types.ObjectId(id)) },
    status: "confirmed",
  });
  const records =
    typeof (query as { select?: unknown }).select === "function"
      ? await (query as { select: (f: string) => Promise<Array<{ _id: mongoose.Types.ObjectId; key: string }>> }).select("_id key")
      : await (query as unknown as Promise<Array<{ _id: mongoose.Types.ObjectId; key: string }>>);

  await Promise.all(
    records.map(async (item) => {
      urlMap.set(item._id.toString(), await resolveMediaKeyUrl(item.key));
    })
  );

  return urlMap;
}

export async function confirmUpload(
  mediaId: string,
  userId: string
): Promise<ConfirmUploadResult> {
  const media = await MediaModel.findById(mediaId);

  if (!media) {
    throw new NotFoundError("Media không tồn tại.");
  }

  if (media.uploadedBy.toString() !== userId) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Người dùng không đủ quyền thực hiện hành động."
    );
  }

  try {
    await minioClient.statObject(env.MINIO_BUCKET, media.key);
  } catch {
    throw new BadRequestError(
      "MEDIA_NOT_UPLOADED",
      "File chưa được upload lên MinIO."
    );
  }

  media.status = "confirmed";
  await media.save();

  logger.info("media.confirmed", { mediaId, userId, key: media.key });

  return { id: mediaId, status: "confirmed" };
}

export async function listMedia(
  userId: string,
  role: string,
  filters: ListMediaQuery
): Promise<ListMediaResult> {
  const page = filters.page ?? 1;
  const limit = filters.limit ?? 20;
  const skip = (page - 1) * limit;

  const query: Record<string, unknown> = {};

  if (role !== "admin") {
    query.uploadedBy = new mongoose.Types.ObjectId(userId);
  }

  if (filters.type) {
    query.type = filters.type;
  }

  const [items, total] = await Promise.all([
    MediaModel.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    MediaModel.countDocuments(query),
  ]);

  const serializedItems: MediaListItem[] = await Promise.all(
    items.map(async (item) => {
      // Private buckets hand out short-lived preview URLs; public buckets use
      // the permanent URL so the media library doesn't hit 403 after 15 min.
      const url = await resolveMediaKeyUrl(item.key);
      return {
        id: item._id.toString(),
        bucket: item.bucket,
        key: item.key,
        originalName: item.originalName,
        mimeType: item.mimeType,
        size: item.size,
        type: item.type,
        status: item.status,
        url,
        uploadedBy: item.uploadedBy.toString(),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      };
    })
  );

  return {
    items: serializedItems,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

export async function deleteMedia(
  id: string,
  userId: string,
  role: string
): Promise<void> {
  const media = await MediaModel.findById(id);

  if (!media) {
    throw new NotFoundError("Media không tồn tại.");
  }

  if (role !== "admin" && media.uploadedBy.toString() !== userId) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Người dùng không đủ quyền thực hiện hành động."
    );
  }

  const [usedByQuestion, usedByExam] = await Promise.all([
    QuestionModel.exists({
      $or: [
        { "questions.mediaIds": media._id },
        // Group-level image stored as an id string inside the group config.
        { "config.imageMediaId": media._id.toString() },
      ],
    }),
    ExamModel.exists({
      $or: [
        { listeningAudioMediaId: media._id },
        { "sections.mediaIds": media._id },
        { "sections.questionGroups.questions.mediaIds": media._id },
        { "sections.questionGroups.config.imageMediaId": media._id.toString() },
      ],
    }),
  ]);

  if (usedByQuestion || usedByExam) {
    throw new BadRequestError(
      "MEDIA_IN_USE",
      "Không thể xóa media đang được câu hỏi hoặc đề thi sử dụng."
    );
  }

  try {
    await minioClient.removeObject(env.MINIO_BUCKET, media.key);
  } catch {
    // MinIO object might already be gone
  }

  await MediaModel.findByIdAndDelete(id);
}
