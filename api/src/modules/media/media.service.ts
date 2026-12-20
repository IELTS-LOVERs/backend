import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import {
  BadRequestError,
  ConflictError,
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
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { CollectionModel } from "../collections/collection.model.js";
import { CourseLessonModel } from "../courses/course-lesson.model.js";
import { CourseModel } from "../courses/course.model.js";
import { ExamImportJobModel } from "../exam-import/exam-import-job.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { QuestionModel } from "../questions/question.model.js";
import { collectRichDocMediaIds } from "../rich-text/rich-doc.validation.js";
import { SpeakingRecordingModel } from "../speaking/speaking-recording.model.js";
import { UserModel } from "../users/user.model.js";
import { UserVocabularyModel } from "../vocabulary/user-vocabulary.model.js";
import { MediaModel, type MediaType } from "./media.model.js";
import {
  AUDIO_MIME_TYPES,
  DOCUMENT_MIME_TYPES,
  IMAGE_MIME_TYPES,
  MAX_AUDIO_BYTES,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  type ListMediaQuery,
  type PresignAvatarUploadBody,
  type PresignUploadBody,
} from "./media.validation.js";

export const PRESIGN_EXPIRES_IN_SECONDS = 15 * 60;
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
export const MAX_MEDIA_BYTES = MAX_AUDIO_BYTES;
export { MAX_AUDIO_BYTES, MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES };
const MAGIC_HEADER_BYTES = 64;

const AUDIO_MIME_SET = new Set<string>(AUDIO_MIME_TYPES);
const IMAGE_MIME_SET = new Set<string>(IMAGE_MIME_TYPES);
const DOCUMENT_MIME_SET = new Set<string>(DOCUMENT_MIME_TYPES);

function isMimeAllowedForType(type: MediaType, mimeType: string): boolean {
  if (type === "audio") return AUDIO_MIME_SET.has(mimeType);
  if (type === "image") return IMAGE_MIME_SET.has(mimeType);
  if (type === "document") return DOCUMENT_MIME_SET.has(mimeType);
  return false;
}

function getMaxBytesForMedia(type?: MediaType, mimeType?: string): number {
  const resolvedType: MediaType | undefined =
    type ??
    (mimeType && IMAGE_MIME_SET.has(mimeType)
      ? "image"
      : mimeType && DOCUMENT_MIME_SET.has(mimeType)
        ? "document"
        : mimeType && AUDIO_MIME_SET.has(mimeType)
          ? "audio"
          : undefined);

  if (resolvedType === "image") return MAX_IMAGE_BYTES;
  if (resolvedType === "document") return MAX_DOCUMENT_BYTES;
  return MAX_AUDIO_BYTES;
}

/** TTL for media-library preview URLs, used only when the bucket is private. */
const MEDIA_GET_URL_EXPIRES_IN_SECONDS = 15 * 60;

export interface PresignedUploadResult {
  mediaId: string;
  uploadUrl: string;
  publicUrl: string;
  previewUrl: string;
  expiresInSeconds: number;
}

export interface ConfirmUploadResult {
  id: string;
  status: "confirmed";
  previewUrl: string;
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
  const [media, uploadUrl, previewUrl] = await Promise.all([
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
    resolveMediaKeyUrl(params.key),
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
    previewUrl,
    expiresInSeconds: PRESIGN_EXPIRES_IN_SECONDS,
  };
}

export async function createPresignedUpload(
  data: PresignUploadBody,
  userId: string
): Promise<PresignedUploadResult> {
  if (!isMimeAllowedForType(data.type, data.mimeType)) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "mimeType không khớp với loại media đã chọn."
    );
  }
  const maxBytes = getMaxBytesForMedia(data.type, data.mimeType);
  if (!Number.isFinite(data.size) || data.size <= 0 || data.size > maxBytes) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      `Kích thước file không hợp lệ (tối đa ${Math.round(maxBytes / (1024 * 1024))}MB).`
    );
  }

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

  const records = (await MediaModel.find({
    _id: { $in: uniqueIds.map((id) => new mongoose.Types.ObjectId(id)) },
    status: "confirmed",
  })
    .select("_id key")
    .lean()) as Array<{ _id: mongoose.Types.ObjectId; key: string }>;

  await Promise.all(
    records.map(async (item) => {
      urlMap.set(item._id.toString(), await resolveMediaKeyUrl(item.key));
    })
  );

  return urlMap;
}

export function normalizeUploadedContentType(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || base === "application/octet-stream" || base === "binary/octet-stream") {
    return null;
  }
  switch (base) {
    case "audio/mp3":
    case "audio/x-mpeg":
      return "audio/mpeg";
    case "audio/x-wav":
    case "audio/wave":
    case "audio/vnd.wave":
      return "audio/wav";
    case "audio/x-webm":
      return "audio/webm";
    case "application/ogg":
      return "audio/ogg";
    case "audio/x-m4a":
    case "audio/m4a":
      return "audio/mp4";
    case "image/jpg":
    case "image/pjpeg":
      return "image/jpeg";
    case "application/x-pdf":
      return "application/pdf";
    default:
      return base;
  }
}

export function matchesMagicBytes(mimeType: string, buf: Buffer): boolean {
  switch (mimeType) {
    case "image/png":
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case "image/jpeg":
      return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case "image/webp":
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "audio/wav":
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WAVE"
      );
    case "audio/mpeg": {
      if (buf.length < 2) return false;
      // ID3v2 header: "ID3" + 2-byte version (< 0xff) + flags (lower 4 bits 0) + 4 synchsafe size bytes (< 0x80)
      if (
        buf.length >= 10 &&
        buf[0] === 0x49 &&
        buf[1] === 0x44 &&
        buf[2] === 0x33 &&
        buf[3] < 0xff &&
        buf[4] < 0xff &&
        (buf[5] & 0x0f) === 0 &&
        buf[6] < 0x80 &&
        buf[7] < 0x80 &&
        buf[8] < 0x80 &&
        buf[9] < 0x80
      ) {
        return true;
      }
      // Allow leading NUL padding before raw MPEG Layer II/III frame sync (rejects UTF-16 LE BOM 0xff 0xfe)
      let offset = 0;
      while (offset < buf.length && buf[offset] === 0x00) {
        offset += 1;
      }
      if (offset + 1 >= buf.length) return false;
      const b0 = buf[offset];
      const b1 = buf[offset + 1];
      const layerBits = b1 & 0x06;
      return (
        b0 === 0xff &&
        (b1 & 0xe0) === 0xe0 &&
        (layerBits === 0x02 || layerBits === 0x04) &&
        (b1 & 0x18) !== 0x08
      );
    }
    case "audio/ogg":
      return buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS";
    case "audio/webm":
      return (
        buf.length >= 4 &&
        buf[0] === 0x1a &&
        buf[1] === 0x45 &&
        buf[2] === 0xdf &&
        buf[3] === 0xa3
      );
    case "audio/mp4":
      return buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp";
    case "application/pdf":
      return buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return (
        buf.length >= 4 &&
        buf[0] === 0x50 &&
        buf[1] === 0x4b &&
        buf[2] === 0x03 &&
        buf[3] === 0x04
      );
    default:
      return false;
  }
}

export async function readPartialObjectHeader(key: string, length: number): Promise<Buffer> {
  const stream = await minioClient.getPartialObject(env.MINIO_BUCKET, key, 0, length);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("close", onEnd);
      stream.removeListener("error", onError);
      if (typeof stream.destroy === "function") {
        stream.destroy();
      }
      if (err) {
        reject(err);
      } else {
        resolve(Buffer.concat(chunks, total).subarray(0, length));
      }
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.length;
      if (total >= length) {
        finish();
      }
    };

    const onEnd = () => finish();
    const onError = (err: unknown) => finish(err);

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("close", onEnd);
    stream.once("error", onError);
  });
}

export async function removeInvalidObjectAndThrow(key: string, message: string): Promise<never> {
  await minioClient.removeObject(env.MINIO_BUCKET, key).catch((err: unknown) => {
    logger.warn("media.invalid_cleanup_failed", {
      key,
      message: err instanceof Error ? err.message : String(err),
    });
  });
  throw new BadRequestError("MEDIA_INVALID_FILE", message);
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

  let stat: { size?: number; metaData?: Record<string, unknown> };
  try {
    stat = await minioClient.statObject(env.MINIO_BUCKET, media.key);
  } catch (error) {
    logger.warn("media.stat_failed", {
      mediaId,
      key: media.key,
      message: error instanceof Error ? error.message : String(error),
    });
    throw new BadRequestError(
      "MEDIA_NOT_UPLOADED",
      "File chưa được upload lên MinIO."
    );
  }

  const maxBytes = media.key.startsWith("avatars/")
    ? MAX_AVATAR_BYTES
    : getMaxBytesForMedia(media.type, media.mimeType);

  if (
    typeof stat.size !== "number" ||
    !Number.isFinite(stat.size) ||
    stat.size <= 0 ||
    stat.size > maxBytes
  ) {
    await removeInvalidObjectAndThrow(
      media.key,
      `Kích thước file không hợp lệ (tối đa ${Math.round(maxBytes / (1024 * 1024))}MB).`
    );
  }

  const uploadedMime = normalizeUploadedContentType(stat.metaData?.["content-type"]);
  if (uploadedMime !== null && uploadedMime !== media.mimeType) {
    await removeInvalidObjectAndThrow(
      media.key,
      "Định dạng Content-Type của file không khớp với thông tin đã đăng ký."
    );
  }

  let headerBytes: Buffer;
  try {
    headerBytes = await readPartialObjectHeader(media.key, MAGIC_HEADER_BYTES);
  } catch (error) {
    logger.warn("media.read_header_failed", {
      mediaId,
      key: media.key,
      message: error instanceof Error ? error.message : String(error),
    });
    return removeInvalidObjectAndThrow(
      media.key,
      "Không thể kiểm tra nội dung file đã tải lên."
    );
  }

  if (!matchesMagicBytes(media.mimeType, headerBytes)) {
    await removeInvalidObjectAndThrow(
      media.key,
      "Nội dung file không khớp với định dạng media cho phép."
    );
  }

  media.size = stat.size as number;
  media.status = "confirmed";
  await media.save();

  const previewUrl = await resolveMediaKeyUrl(media.key);

  logger.info("media.confirmed", { mediaId, userId, key: media.key, size: media.size });

  return { id: mediaId, status: "confirmed", previewUrl };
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

  const keyRegex = new RegExp(`(?:^|/)${escapeRegExp(media.key)}(?:\\?|$)`);

  const mediaIdStr = media._id.toString();

  const [
    usedByQuestion,
    usedByExam,
    usedByUserAvatar,
    usedByCollection,
    usedByVocabulary,
  ] = await Promise.all([
    QuestionModel.exists({
      $or: [
        { richMediaIds: media._id },
        { "questions.mediaIds": media._id },
        { "questions.speakingSupport.sampleAnswerAudioMediaId": media._id },
        // Group-level image / intro audio / sample image stored as an id string inside the group config.
        { "config.imageMediaId": mediaIdStr },
        { "config.introAudioMediaId": mediaIdStr },
        { "config.sampleAnswerImageMediaId": mediaIdStr },
      ],
    }),
    ExamModel.exists({
      $or: [
        { richMediaIds: media._id },
        { listeningAudioMediaId: media._id },
        { "sections.mediaIds": media._id },
        { "sections.questionGroups.questions.mediaIds": media._id },
        { "sections.questionGroups.questions.speakingSupport.sampleAnswerAudioMediaId": media._id },
        { "sections.questionGroups.config.imageMediaId": mediaIdStr },
        { "sections.questionGroups.config.introAudioMediaId": mediaIdStr },
        { "sections.questionGroups.config.sampleAnswerImageMediaId": mediaIdStr },
        { bannerUrl: keyRegex },
        { "postSubmissionResources.solutionVideoUrl": keyRegex },
        { "postSubmissionResources.solutionDocumentUrl": keyRegex },
        { "postSubmissionResources.solutionDocumentMediaId": media._id },
        { "postSubmissionResources.vocabularyItems.audioMediaId": media._id },
        { "postSubmissionResources.vocabularyItems.imageMediaId": media._id },
        { "lessonContent.preVocabulary.introImageMediaId": media._id },
        { "lessonContent.preVocabulary.cards.audioMediaId": media._id },
        { "lessonContent.preVocabulary.cards.imageMediaId": media._id },
        { "lessonContent.preVocabulary.warmupGroups.questions.mediaIds": media._id },
        { "lessonContent.preVocabulary.warmupGroups.config.imageMediaId": mediaIdStr },
        { "lessonContent.postVocabulary.imageMatching.items.imageMediaId": media._id },
        { "lessonContent.postVocabulary.miniReading.questionGroups.questions.mediaIds": media._id },
        { "lessonContent.postVocabulary.miniReading.questionGroups.config.imageMediaId": mediaIdStr },
        { "lessonContent.postVocabulary.exerciseGroups.questions.mediaIds": media._id },
        { "lessonContent.postVocabulary.exerciseGroups.config.imageMediaId": mediaIdStr },
      ],
    }),
    UserModel.exists({ avatarMediaId: media._id }),
    CollectionModel.exists({ bannerUrl: keyRegex }),
    UserVocabularyModel.exists({
      $or: [{ audioMediaId: media._id }, { imageMediaId: media._id }],
    }),
  ]);

  if (
    usedByQuestion ||
    usedByExam ||
    usedByUserAvatar ||
    usedByCollection ||
    usedByVocabulary
  ) {
    throw new BadRequestError(
      "MEDIA_IN_USE",
      "Không thể xóa media đang được sử dụng bởi câu hỏi, đề thi, bộ đề, từ vựng hoặc ảnh đại diện."
    );
  }

  const usedBySpeakingRecording = await SpeakingRecordingModel.exists({
    mediaId: media._id,
    $or: [{ status: "uploaded" }, { isSelected: true }],
  });

  if (usedBySpeakingRecording) {
    throw new BadRequestError(
      "MEDIA_IN_USE",
      "Không thể xóa media đang được sử dụng bởi bản thu âm Speaking."
    );
  }

  const usedByExamImport = await ExamImportJobModel.exists({
    status: { $ne: "committed" },
    $or: [{ "source.mediaId": media._id }, { "source.mediaIds": media._id }],
  });

  if (usedByExamImport) {
    throw new ConflictError(
      "MEDIA_IN_USE",
      "Không thể xóa media đang được sử dụng bởi tác vụ nhập đề."
    );
  }

  const [usedByCourse, usedByCourseLesson] = await Promise.all([
    CourseModel.exists({ $or: [{ coverMediaId: media._id }, { richMediaIds: media._id }] }),
    CourseLessonModel.exists({ $or: [{ "documents.mediaId": media._id }, { richMediaIds: media._id }] }),
  ]);

  if (usedByCourse || usedByCourseLesson) {
    throw new BadRequestError(
      "MEDIA_IN_USE",
      "Không thể xóa media đang được sử dụng bởi khóa học hoặc tài liệu bài học."
    );
  }

  // Read legacy rich documents until their indexed media references are backfilled.
  const legacyCourses = {
    descriptionDoc: { $ne: null },
    richMediaIds: { $exists: false },
  };
  const legacyLessons = {
    summaryDoc: { $ne: null },
    richMediaIds: { $exists: false },
  };
  const [hasLegacyCourses, hasLegacyLessons] = await Promise.all([
    CourseModel.exists(legacyCourses),
    CourseLessonModel.exists(legacyLessons),
  ]);
  if (hasLegacyCourses) {
    for await (const course of CourseModel.find(legacyCourses).select("descriptionDoc").lean().cursor()) {
      if (collectRichDocMediaIds(course.descriptionDoc).includes(mediaIdStr)) {
        throw new BadRequestError("MEDIA_IN_USE", "Không thể xóa media đang được sử dụng trong mô tả khóa học.");
      }
    }
  }

  if (hasLegacyLessons) {
    for await (const lesson of CourseLessonModel.find(legacyLessons).select("summaryDoc").lean().cursor()) {
      if (collectRichDocMediaIds(lesson.summaryDoc).includes(mediaIdStr)) {
        throw new BadRequestError("MEDIA_IN_USE", "Không thể xóa media đang được sử dụng trong tóm tắt bài học.");
      }
    }
  }

  try {
    await minioClient.removeObject(env.MINIO_BUCKET, media.key);
  } catch (err) {
    logger.warn("media.remove_object_failed", {
      key: media.key,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  await MediaModel.findByIdAndDelete(id);
}
