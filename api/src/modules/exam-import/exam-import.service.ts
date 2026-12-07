import mongoose, { Types } from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import { enqueueAiJob } from "../ai-gateway/ai-gateway.service.js";
import { AiJobModel } from "../ai-gateway/ai-job.model.js";
import { aiQuotaService, type FeatureQuotaUsage } from "../ai-gateway/ai-quota.service.js";
import { getAiSettings } from "../ai-gateway/ai-settings.model.js";
import { normalizeExamSectionNumbering } from "../exams/exam-numbering.js";
import { ExamModel } from "../exams/exam.model.js";
import * as examService from "../exams/exam.service.js";
import { CreateExamSchema, type CreateExamBody } from "../exams/exam.validation.js";
import { MediaModel } from "../media/media.model.js";
import {
  DOCUMENT_MIME_TYPES,
  IMAGE_MIME_TYPES,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
} from "../media/media.validation.js";
import type { TeacherMode } from "../users/user.model.js";
import {
  ExamImportJobModel,
  type ExamImportSourceType,
  type ExamImportStatus,
  type IExamImportError,
  type IExamImportExtracted,
  type IExamImportHints,
  type IExamImportJob,
  type IExamImportSource,
  type IExamImportWarning,
} from "./exam-import-job.model.js";
import { MAX_IMAGE_FILES, MAX_RAW_TEXT_CHARS } from "./exam-import.extractor.js";
import { computeDraftWarnings } from "./exam-import.postprocess.js";
import type {
  CommitExamImportBody,
  CreateExamImportBody,
  ListExamImportsQuery,
  PatchExamImportDraftBody,
} from "./exam-import.validation.js";

const DOCUMENT_MIME_SET = new Set<string>(DOCUMENT_MIME_TYPES);
const IMAGE_MIME_SET = new Set<string>(IMAGE_MIME_TYPES);

export interface ExamImportActor {
  id: string;
  role: string;
  teacherMode?: TeacherMode;
}

export interface ExamImportListItem {
  id: string;
  status: ExamImportStatus;
  sourceType: ExamImportSourceType;
  source: {
    originalName: string;
    mimeType?: string;
    size: number;
    pageCount?: number;
    visionPageCount?: number;
  };
  hints: IExamImportHints;
  warningsCount: number;
  attemptCount: number;
  aiJobId?: string;
  examId?: string;
  error?: IExamImportError;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExamImportDetail {
  id: string;
  status: ExamImportStatus;
  sourceType: ExamImportSourceType;
  source: {
    mediaId?: string;
    mediaIds?: string[];
    rawText?: string;
    mimeType?: string;
    originalName: string;
    size: number;
    pageCount?: number;
    visionPageCount?: number;
  };
  hints: IExamImportHints;
  extracted?: {
    textChars: number;
    pagesNeedingVision: number[];
    embeddedImageMediaIds: string[];
    storageKey?: string;
    preview?: string;
  };
  draft?: CreateExamBody;
  warnings: IExamImportWarning[];
  attemptCount: number;
  aiJobId?: string;
  error?: IExamImportError;
  examId?: string;
  createdAt: Date;
  updatedAt: Date;
}

function assertValidObjectId(id: string, label = "ID lượt nhập đề"): void {
  if (!mongoose.isValidObjectId(id)) {
    throw new BadRequestError("VALIDATION_ERROR", `${label} không hợp lệ.`);
  }
}

function assertJobOwnership(
  job: Pick<IExamImportJob, "createdBy">,
  actor: ExamImportActor
): void {
  if (actor.role !== "admin" && job.createdBy.toString() !== actor.id) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền truy cập lượt nhập đề này."
    );
  }
}

async function assertExamImportFeatureEnabled(): Promise<void> {
  if (!env.AI_FEATURES_ENABLED) {
    throw new ServiceUnavailableError("AI_DISABLED", "Tính năng AI đang tạm tắt.");
  }

  const settings = await getAiSettings();
  if (settings.featureToggles.exam_import === false) {
    throw new ServiceUnavailableError(
      "AI_DISABLED",
      "Tính năng AI nhập đề hiện đang tạm tắt."
    );
  }
}

function serializeSource(source: IExamImportSource): ExamImportDetail["source"] {
  return {
    ...(source.mediaId ? { mediaId: source.mediaId.toString() } : {}),
    ...(source.mediaIds?.length
      ? { mediaIds: source.mediaIds.map((id) => id.toString()) }
      : {}),
    ...(source.rawText !== undefined ? { rawText: source.rawText } : {}),
    ...(source.mimeType !== undefined ? { mimeType: source.mimeType } : {}),
    originalName: source.originalName,
    size: source.size,
    ...(source.pageCount !== undefined ? { pageCount: source.pageCount } : {}),
    ...(source.visionPageCount !== undefined
      ? { visionPageCount: source.visionPageCount }
      : {}),
  };
}

function serializeExtracted(
  extracted: IExamImportExtracted | undefined
): ExamImportDetail["extracted"] {
  if (!extracted) return undefined;
  return {
    textChars: extracted.textChars,
    pagesNeedingVision: extracted.pagesNeedingVision ?? [],
    embeddedImageMediaIds: (extracted.embeddedImageMediaIds ?? []).map((id) =>
      id.toString()
    ),
    ...(extracted.storageKey ? { storageKey: extracted.storageKey } : {}),
    ...(extracted.preview !== undefined ? { preview: extracted.preview } : {}),
  };
}

export function serializeExamImportDetail(job: IExamImportJob): ExamImportDetail {
  return {
    id: job._id.toString(),
    status: job.status,
    sourceType: job.sourceType,
    source: serializeSource(job.source),
    hints: job.hints ?? { kind: "practice" },
    ...(job.extracted ? { extracted: serializeExtracted(job.extracted) } : {}),
    ...(job.draft !== undefined ? { draft: job.draft } : {}),
    warnings: job.warnings ?? [],
    attemptCount: job.attemptCount ?? 0,
    ...(job.aiJobId ? { aiJobId: job.aiJobId.toString() } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.examId ? { examId: job.examId.toString() } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export function serializeExamImportListItem(job: IExamImportJob): ExamImportListItem {
  return {
    id: job._id.toString(),
    status: job.status,
    sourceType: job.sourceType,
    source: {
      originalName: job.source.originalName,
      ...(job.source.mimeType ? { mimeType: job.source.mimeType } : {}),
      size: job.source.size,
      ...(job.source.pageCount !== undefined ? { pageCount: job.source.pageCount } : {}),
      ...(job.source.visionPageCount !== undefined
        ? { visionPageCount: job.source.visionPageCount }
        : {}),
    },
    hints: job.hints ?? { kind: "practice" },
    warningsCount: job.warnings?.length ?? 0,
    attemptCount: job.attemptCount ?? 0,
    ...(job.aiJobId ? { aiJobId: job.aiJobId.toString() } : {}),
    ...(job.examId ? { examId: job.examId.toString() } : {}),
    ...(job.error ? { error: job.error } : {}),
    createdBy: job.createdBy.toString(),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export async function createExamImportJob(
  input: CreateExamImportBody,
  actor: ExamImportActor
): Promise<{
  id: string;
  status: "uploaded";
  aiJobId: string;
  quota: FeatureQuotaUsage;
}> {
  await assertExamImportFeatureEnabled();

  const hints: IExamImportHints = {
    kind: input.hints?.kind ?? "practice",
    ...(input.hints?.skill ? { skill: input.hints.skill } : {}),
    ...(input.hints?.title ? { title: input.hints.title } : {}),
  };

  let resolvedSourceType: ExamImportSourceType;
  let source: IExamImportSource;

  if (input.sourceType === "images" || (!input.sourceType && input.mediaIds?.length)) {
    const rawIds = input.mediaIds ?? [];
    if (rawIds.length === 0 || rawIds.length > MAX_IMAGE_FILES) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Cần từ 1 đến ${MAX_IMAGE_FILES} hình ảnh.`
      );
    }

    const mediaDocs = (await MediaModel.find({
      _id: { $in: rawIds.map((id) => new Types.ObjectId(id)) },
    }).lean()) as Array<{
      _id: Types.ObjectId;
      uploadedBy: Types.ObjectId;
      status: string;
      mimeType: string;
      originalName: string;
      size: number;
    }>;

    const byId = new Map(mediaDocs.map((m) => [m._id.toString(), m]));
    const orderedDocs = rawIds.map((id) => {
      const doc = byId.get(id);
      if (!doc) {
        throw new NotFoundError("Không tìm thấy tệp hình ảnh nguồn.");
      }
      if (actor.role !== "admin" && doc.uploadedBy.toString() !== actor.id) {
        throw new ForbiddenError("FORBIDDEN", "Bạn không sở hữu tệp hình ảnh này.");
      }
      if (doc.status !== "confirmed") {
        throw new BadRequestError(
          "IMPORT_UNSUPPORTED_FILE",
          "Hình ảnh chưa hoàn tất xác nhận tải lên."
        );
      }
      if (!IMAGE_MIME_SET.has(doc.mimeType)) {
        throw new BadRequestError(
          "IMPORT_UNSUPPORTED_FILE",
          "Chỉ hỗ trợ hình ảnh định dạng PNG, JPEG hoặc WebP."
        );
      }
      if (typeof doc.size !== "number" || doc.size <= 0 || doc.size > MAX_IMAGE_BYTES) {
        throw new BadRequestError(
          "IMPORT_UNSUPPORTED_FILE",
          "Mỗi hình ảnh không được vượt quá 10MB."
        );
      }
      return doc;
    });

    resolvedSourceType = "images";
    source = {
      mediaIds: orderedDocs.map((d) => d._id),
      mimeType: orderedDocs[0].mimeType,
      originalName:
        orderedDocs.length === 1
          ? orderedDocs[0].originalName
          : `${orderedDocs[0].originalName} (+${orderedDocs.length - 1} ảnh)`,
      size: orderedDocs.reduce((sum, d) => sum + d.size, 0),
    };
  } else if (input.sourceType === "text" || (!input.sourceType && input.rawText !== undefined)) {
    const trimmed = (input.rawText ?? "").trim();
    if (!trimmed) {
      throw new BadRequestError("VALIDATION_ERROR", "Nội dung văn bản không được để trống.");
    }
    if (trimmed.length > MAX_RAW_TEXT_CHARS) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        `Nội dung văn bản không được vượt quá ${MAX_RAW_TEXT_CHARS.toLocaleString("vi-VN")} ký tự.`
      );
    }

    resolvedSourceType = "text";
    source = {
      rawText: trimmed,
      mimeType: "text/plain",
      originalName: hints.title ? `${hints.title}.txt` : "pasted-text.txt",
      size: Buffer.byteLength(trimmed, "utf8"),
    };
  } else {
    if (!input.mediaId) {
      throw new BadRequestError("VALIDATION_ERROR", "Thiếu mediaId tài liệu nguồn.");
    }

    const media = (await MediaModel.findById(input.mediaId).lean()) as {
      _id: Types.ObjectId;
      uploadedBy: Types.ObjectId;
      status: string;
      mimeType: string;
      originalName: string;
      size: number;
    } | null;

    if (!media) {
      throw new NotFoundError("Không tìm thấy tệp tài liệu nguồn.");
    }

    if (actor.role !== "admin" && media.uploadedBy.toString() !== actor.id) {
      throw new ForbiddenError("FORBIDDEN", "Bạn không sở hữu tệp tài liệu này.");
    }

    if (media.status !== "confirmed") {
      throw new BadRequestError(
        "IMPORT_UNSUPPORTED_FILE",
        "Tệp tài liệu chưa hoàn tất xác nhận tải lên."
      );
    }

    if (!DOCUMENT_MIME_SET.has(media.mimeType)) {
      throw new BadRequestError(
        "IMPORT_UNSUPPORTED_FILE",
        "Chỉ hỗ trợ tệp PDF hoặc DOCX."
      );
    }

    if (typeof media.size !== "number" || media.size <= 0 || media.size > MAX_DOCUMENT_BYTES) {
      throw new BadRequestError(
        "IMPORT_UNSUPPORTED_FILE",
        "Dung lượng tệp tài liệu vượt quá giới hạn tối đa 20MB."
      );
    }

    const inferredType: ExamImportSourceType =
      media.mimeType === "application/pdf" ? "pdf" : "docx";
    if (input.sourceType && input.sourceType !== inferredType) {
      throw new BadRequestError(
        "IMPORT_UNSUPPORTED_FILE",
        "Loại tệp không khớp với sourceType đã chọn."
      );
    }

    resolvedSourceType = inferredType;
    source = {
      mediaId: media._id,
      mimeType: media.mimeType,
      originalName: media.originalName,
      size: media.size,
    };
  }

  const job = await ExamImportJobModel.create({
    createdBy: new Types.ObjectId(actor.id),
    status: "uploaded",
    sourceType: resolvedSourceType,
    source,
    hints,
    warnings: [],
    attemptCount: 0,
  });

  let aiJob: Awaited<ReturnType<typeof enqueueAiJob>>;
  try {
    aiJob = await enqueueAiJob({
      type: "exam_import_parse",
      feature: "exam_import",
      requestedBy: actor.id,
      targetRef: { kind: "import_job", id: job._id },
      idempotencyKey: `exam_import:${job._id.toString()}:attempt:0`,
    });
  } catch (error: unknown) {
    await ExamImportJobModel.findByIdAndDelete(job._id).catch(() => undefined);
    throw error;
  }

  job.aiJobId = new Types.ObjectId(aiJob.id);
  await job.save();

  const usage = await aiQuotaService.getUsage(actor.id);

  return {
    id: job._id.toString(),
    status: "uploaded",
    aiJobId: aiJob.id,
    quota: usage.items.exam_import,
  };
}

export async function listExamImportJobs(
  query: ListExamImportsQuery,
  actor: ExamImportActor
): Promise<{
  items: ExamImportListItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}> {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const skip = (page - 1) * limit;

  const filter: Record<string, unknown> = {};
  if (actor.role !== "admin") {
    filter.createdBy = new Types.ObjectId(actor.id);
  }
  if (query.status) {
    filter.status = query.status;
  }

  const [docs, total] = await Promise.all([
    ExamImportJobModel.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    ExamImportJobModel.countDocuments(filter),
  ]);

  return {
    items: docs.map((doc) => serializeExamImportListItem(doc as IExamImportJob)),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
}

export async function getExamImportJobById(
  id: string,
  actor: ExamImportActor
): Promise<ExamImportDetail> {
  assertValidObjectId(id);

  const job = (await ExamImportJobModel.findById(id).lean()) as IExamImportJob | null;
  if (!job) {
    throw new NotFoundError("Không tìm thấy tác vụ nhập đề.");
  }

  assertJobOwnership(job, actor);
  return serializeExamImportDetail(job);
}

export async function patchExamImportDraft(
  id: string,
  input: PatchExamImportDraftBody,
  actor: ExamImportActor
): Promise<{
  draft: CreateExamBody;
  warnings: IExamImportWarning[];
}> {
  assertValidObjectId(id);

  const job = (await ExamImportJobModel.findById(id)) as IExamImportJob | null;
  if (!job) {
    throw new NotFoundError("Không tìm thấy tác vụ nhập đề.");
  }

  assertJobOwnership(job, actor);

  if (job.status === "committed") {
    throw new ConflictError(
      "IMPORT_ALREADY_COMMITTED",
      "Lượt nhập đề này đã được tạo thành đề thi."
    );
  }

  if (job.status !== "ready") {
    throw new ConflictError(
      "CONFLICT",
      "Chỉ có thể chỉnh sửa bản nháp khi lượt nhập đề đã sẵn sàng."
    );
  }

  const parsed = CreateExamSchema.shape.body.safeParse(input.draft);
  if (!parsed.success) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Dữ liệu bản nháp không hợp lệ.",
      parsed.error.issues
    );
  }

  const { sections: numberedSections } = normalizeExamSectionNumbering(
    parsed.data.sections
  );
  const nextDraft: CreateExamBody = {
    ...parsed.data,
    sections: numberedSections as CreateExamBody["sections"],
  };

  const preservedBaseWarnings = (job.warnings ?? []).filter(
    (w) => w.code === "unsupported_block" && w.path === "source"
  );
  const nextWarnings = computeDraftWarnings(nextDraft, preservedBaseWarnings);

  job.draft = nextDraft;
  job.warnings = nextWarnings;
  await job.save();

  return {
    draft: nextDraft,
    warnings: nextWarnings,
  };
}

export async function commitExamImportJob(
  id: string,
  input: CommitExamImportBody,
  actor: ExamImportActor
): Promise<{ examId: string }> {
  assertValidObjectId(id);

  const job = (await ExamImportJobModel.findById(id).lean()) as IExamImportJob | null;
  if (!job) {
    throw new NotFoundError("Không tìm thấy tác vụ nhập đề.");
  }

  assertJobOwnership(job, actor);

  if (job.status === "committed") {
    throw new ConflictError(
      "IMPORT_ALREADY_COMMITTED",
      "Lượt nhập đề này đã được tạo thành đề thi."
    );
  }

  if (job.status !== "ready") {
    throw new ConflictError(
      "CONFLICT",
      "Lượt nhập đề chưa ở trạng thái sẵn sàng để tạo đề thi."
    );
  }

  if (!job.draft) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Lượt nhập đề không có bản nháp hợp lệ để tạo đề."
    );
  }

  const { sections: numberedSections } = normalizeExamSectionNumbering(
    job.draft.sections ?? []
  );

  const candidateBody = {
    ...job.draft,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    sections: numberedSections,
  };

  const parsed = CreateExamSchema.shape.body.safeParse(candidateBody);
  if (!parsed.success) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Dữ liệu bản nháp không hợp lệ.",
      parsed.error.issues
    );
  }

  const createdExam = await examService.create(parsed.data, actor.id);

  const committed = await ExamImportJobModel.findOneAndUpdate(
    { _id: job._id, status: "ready" },
    {
      $set: {
        status: "committed",
        examId: new Types.ObjectId(createdExam.id),
        draft: parsed.data,
      },
    },
    { returnDocument: "after" }
  );

  if (!committed) {
    await ExamModel.findByIdAndDelete(createdExam.id).catch((err: unknown) => {
      logger.warn("exam_import.commit_race_cleanup_failed", {
        examId: createdExam.id,
        jobId: job._id.toString(),
        message: err instanceof Error ? err.message : String(err),
      });
    });
    throw new ConflictError(
      "IMPORT_ALREADY_COMMITTED",
      "Lượt nhập đề này đã được tạo thành đề thi."
    );
  }

  return { examId: createdExam.id };
}

export async function retryExamImportJob(
  id: string,
  actor: ExamImportActor
): Promise<{
  id: string;
  status: "uploaded";
  aiJobId: string;
  attemptCount: number;
}> {
  assertValidObjectId(id);

  const job = (await ExamImportJobModel.findById(id).lean()) as IExamImportJob | null;
  if (!job) {
    throw new NotFoundError("Không tìm thấy tác vụ nhập đề.");
  }

  assertJobOwnership(job, actor);

  if (job.status !== "failed") {
    throw new ConflictError(
      "CONFLICT",
      "Chỉ có thể thử lại các lượt nhập đề đang ở trạng thái lỗi."
    );
  }

  if ((job.attemptCount ?? 0) >= 3) {
    throw new ConflictError(
      "CONFLICT",
      "Lượt nhập đề đã vượt quá số lần thử lại tối đa (3 lần)."
    );
  }

  const activeAiJobFilter: Record<string, unknown> = job.aiJobId
    ? {
        $or: [
          { _id: job.aiJobId },
          { "targetRef.kind": "import_job", "targetRef.id": job._id },
        ],
        status: { $in: ["queued", "running"] },
      }
    : {
        "targetRef.kind": "import_job",
        "targetRef.id": job._id,
        status: { $in: ["queued", "running"] },
      };

  const hasActiveAiJob = await AiJobModel.exists(activeAiJobFilter);
  if (hasActiveAiJob) {
    throw new ConflictError(
      "CONFLICT",
      "Tác vụ phân tích AI trước đó vẫn đang chạy."
    );
  }

  await assertExamImportFeatureEnabled();

  const claimed = (await ExamImportJobModel.findOneAndUpdate(
    { _id: job._id, status: "failed", attemptCount: { $lt: 3 } },
    {
      $inc: { attemptCount: 1 },
      $set: { status: "uploaded" },
      $unset: { error: 1 },
    },
    { returnDocument: "after" }
  )) as IExamImportJob | null;

  if (!claimed) {
    throw new ConflictError("CONFLICT", "Không thể thử lại lượt nhập đề này.");
  }

  let aiJob: Awaited<ReturnType<typeof enqueueAiJob>>;
  try {
    aiJob = await enqueueAiJob({
      type: "exam_import_parse",
      feature: "exam_import",
      requestedBy: actor.id,
      targetRef: { kind: "import_job", id: claimed._id },
      idempotencyKey: `exam_import:${claimed._id.toString()}:attempt:${claimed.attemptCount}`,
    });
  } catch (error: unknown) {
    await ExamImportJobModel.updateOne(
      { _id: claimed._id, status: "uploaded" },
      {
        $set: {
          status: "failed",
          ...(job.error ? { error: job.error } : {}),
        },
        $inc: { attemptCount: -1 },
      }
    ).catch(() => undefined);
    throw error;
  }

  await ExamImportJobModel.updateOne(
    { _id: claimed._id },
    { $set: { aiJobId: new Types.ObjectId(aiJob.id) } }
  );

  return {
    id: claimed._id.toString(),
    status: "uploaded",
    aiJobId: aiJob.id,
    attemptCount: claimed.attemptCount,
  };
}

export async function deleteExamImportJob(
  id: string,
  actor: ExamImportActor
): Promise<{ deleted: true }> {
  assertValidObjectId(id);

  const job = (await ExamImportJobModel.findById(id).lean()) as IExamImportJob | null;
  if (!job) {
    throw new NotFoundError("Không tìm thấy tác vụ nhập đề.");
  }

  assertJobOwnership(job, actor);

  await ExamImportJobModel.findByIdAndDelete(job._id);

  if (job.status !== "committed" && job.extracted?.storageKey) {
    await minioClient
      .removeObject(env.MINIO_BUCKET, job.extracted.storageKey)
      .catch((err: unknown) => {
        logger.warn("exam_import.cleanup_extracted_failed", {
          jobId: job._id.toString(),
          storageKey: job.extracted?.storageKey,
          message: err instanceof Error ? err.message : String(err),
        });
      });
  }

  return { deleted: true };
}
