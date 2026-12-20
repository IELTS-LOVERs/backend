import { Types } from "mongoose";
import {
  AppError,
  BadRequestError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import { chatJson } from "../ai-gateway/ai-json.js";
import type { IAiJob } from "../ai-gateway/ai-job.model.js";
import {
  AiJobWorker,
  defaultAiJobWorker,
  type AiJobHandlerResult,
  type AiJobRun,
} from "../ai-gateway/ai-job.worker.js";
import { getAiSettings } from "../ai-gateway/ai-settings.model.js";
import { AiProviderError, type OpenRouterClient } from "../ai-gateway/openrouter.client.js";
import { getPrompt } from "../ai-gateway/prompt-registry.js";
import { MediaModel } from "../media/media.model.js";
import { ExamImportJobModel, type IExamImportJob } from "./exam-import-job.model.js";
import {
  extractDocx,
  extractImagesSource,
  extractPdf,
  extractTextSource,
  type ExtractedDocumentResult,
} from "./exam-import.extractor.js";
import { postprocessExamImportDraft } from "./exam-import.postprocess.js";

export interface ExamImportWorkerDeps {
  client?: OpenRouterClient;
  run?: AiJobRun;
  maxAttempts?: number;
  readObjectBuffer?: (bucket: string, key: string) => Promise<Buffer>;
  putObjectBuffer?: (
    bucket: string,
    key: string,
    buffer: Buffer,
    contentType?: string
  ) => Promise<void>;
}

const PERMANENT_JOB_ERROR_CODES = new Set([
  "AI_DISABLED",
  "AI_INVALID_RESPONSE",
  "VALIDATION_ERROR",
  "RECORDING_INVALID",
  "NOT_FOUND",
  "FORBIDDEN",
  "PREMIUM_REQUIRED",
]);

export function isRetryableExamImportError(error: unknown): boolean {
  if (error instanceof AiProviderError) {
    return error.retryable;
  }
  if (error instanceof AppError) {
    return !PERMANENT_JOB_ERROR_CODES.has(error.errorCode) && error.statusCode >= 500;
  }
  return true;
}

async function defaultReadObjectBuffer(bucket: string, key: string): Promise<Buffer> {
  const stream = await minioClient.getObject(bucket, key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function defaultPutObjectBuffer(
  bucket: string,
  key: string,
  buffer: Buffer,
  contentType = "application/json"
): Promise<void> {
  await minioClient.putObject(bucket, key, buffer, buffer.length, {
    "Content-Type": contentType,
  });
}

async function loadMediaBuffer(
  mediaId: Types.ObjectId | string | undefined,
  readObjectBuffer: (bucket: string, key: string) => Promise<Buffer>
): Promise<{ buffer: Buffer; mimeType: string; originalName: string }> {
  if (!mediaId) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Thiếu tệp tài liệu nguồn để trích xuất."
    );
  }

  const media = (await MediaModel.findById(mediaId)
    .select("bucket key mimeType originalName")
    .lean()) as {
    bucket?: string;
    key?: string;
    mimeType?: string;
    originalName?: string;
  } | null;

  if (!media?.key) {
    throw new BadRequestError(
      "IMPORT_PARSE_FAILED",
      "Không tìm thấy tệp tài liệu nguồn trong kho lưu trữ."
    );
  }

  const buffer = await readObjectBuffer(media.bucket || env.MINIO_BUCKET, media.key);
  return {
    buffer,
    mimeType: media.mimeType || "application/octet-stream",
    originalName: media.originalName || "document",
  };
}

function isAiJobRun(value: unknown): value is AiJobRun {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AiJobRun).ensureLease === "function"
  );
}

export async function handleExamImportJob(
  job: IAiJob,
  runOrDeps?: AiJobRun | ExamImportWorkerDeps
): Promise<AiJobHandlerResult> {
  const deps = isAiJobRun(runOrDeps) ? undefined : runOrDeps;
  const run = isAiJobRun(runOrDeps) ? runOrDeps : deps?.run;
  const importJobId = job.targetRef.id;
  const importJob = (await ExamImportJobModel.findById(
    importJobId
  )) as IExamImportJob | null;

  if (!importJob) {
    throw new NotFoundError("Không tìm thấy tác vụ nhập đề.");
  }

  const readObjectBuffer = deps?.readObjectBuffer ?? defaultReadObjectBuffer;
  const putObjectBuffer = deps?.putObjectBuffer ?? defaultPutObjectBuffer;

  const startUpdate = {
    $set: {
      status: "extracting",
      aiJobId: job._id,
    },
    $unset: { error: 1 },
  };
  if (run) {
    await ExamImportJobModel.updateOne({
      _id: importJobId,
      $or: [
        { status: "uploaded", attemptCount: importJob.attemptCount },
        { aiJobId: job._id, status: { $in: ["extracting", "parsing", "ready"] } },
      ],
    }, startUpdate);
  } else {
    await ExamImportJobModel.findByIdAndUpdate(importJobId, startUpdate);
  }

  try {
    let extracted: ExtractedDocumentResult;
    const sourceType = importJob.sourceType ?? "docx";

    if (sourceType === "text") {
      extracted = extractTextSource(importJob.source?.rawText ?? "");
    } else if (sourceType === "images") {
      const mediaIds = importJob.source?.mediaIds ?? [];
      const loadedImages = await Promise.all(
        mediaIds.map(async (id) => {
          const loaded = await loadMediaBuffer(id, readObjectBuffer);
          return {
            buffer: loaded.buffer,
            mimeType: loaded.mimeType,
            filename: loaded.originalName,
          };
        })
      );
      extracted = await extractImagesSource(loadedImages, {
        visionClient: deps?.client,
        userId: job.requestedBy.toString(),
        jobId: job._id.toString(),
      });
    } else if (sourceType === "pdf") {
      const loaded = await loadMediaBuffer(importJob.source?.mediaId, readObjectBuffer);
      extracted = await extractPdf(loaded.buffer, {
        visionClient: deps?.client,
        userId: job.requestedBy.toString(),
        jobId: job._id.toString(),
        originalName: importJob.source?.originalName || loaded.originalName,
      });
    } else {
      const loaded = await loadMediaBuffer(importJob.source?.mediaId, readObjectBuffer);
      extracted = await extractDocx(loaded.buffer);
    }

    await run?.ensureLease();
    const storageKey = run
      ? `imports/${importJobId.toString()}/${job._id.toString()}-${job.attempts}/extracted.json`
      : `imports/${importJobId.toString()}/extracted.json`;
    let persistedStorageKey: string | undefined;
    try {
      const snapshotPayload = Buffer.from(
        JSON.stringify({
          sourceType: extracted.sourceType,
          textChars: extracted.textChars,
          pageCount: extracted.pageCount,
          pagesNeedingVision: extracted.pagesNeedingVision,
          visionPageCount: extracted.visionPageCount,
          rawText: extracted.rawText,
          ...(extracted.html ? { html: extracted.html } : {}),
        }),
        "utf8"
      );
      await putObjectBuffer(env.MINIO_BUCKET, storageKey, snapshotPayload, "application/json");
      persistedStorageKey = storageKey;
    } catch (storageError: unknown) {
      logger.warn("exam_import.snapshot_upload_failed", {
        importJobId: importJobId.toString(),
        message:
          storageError instanceof Error ? storageError.message : String(storageError),
      });
    }

    const parsingUpdate = {
      $set: {
        status: "parsing",
        "source.pageCount": extracted.pageCount,
        "source.visionPageCount": extracted.visionPageCount,
        extracted: {
          textChars: extracted.textChars,
          pagesNeedingVision: extracted.pagesNeedingVision,
          embeddedImageMediaIds: [],
          ...(persistedStorageKey ? { storageKey: persistedStorageKey } : {}),
          preview: extracted.rawText.slice(0, 600),
        },
      },
    };
    if (run) {
      await ExamImportJobModel.updateOne({ _id: importJobId, aiJobId: job._id, status: "extracting" }, parsingUpdate);
    } else {
      await ExamImportJobModel.findByIdAndUpdate(importJobId, parsingUpdate);
    }

    const settings = await getAiSettings();
    const promptDef = getPrompt("import.structure.v1");

    await run?.ensureLease();
    const aiResult = await chatJson({
      client: deps?.client,
      feature: "exam_import",
      promptKey: promptDef.key,
      promptVersion: promptDef.version,
      system: promptDef.system(settings),
      user: promptDef.user({
        rawText: extracted.rawText,
        html: extracted.html,
        hints: importJob.hints,
      }),
      schema: promptDef.schema,
      maxTokens: promptDef.maxTokens,
      userId: job.requestedBy.toString(),
      jobId: job._id.toString(),
    });

    const { draft, warnings } = postprocessExamImportDraft({
      aiStructure: aiResult.data,
      hints: importJob.hints,
      extractedWarnings: extracted.warnings,
      rawText: extracted.rawText,
    });

    await run?.ensureLease();
    const resultUpdate = {
      $set: {
        status: "ready",
        draft,
        warnings,
      },
      $unset: { error: 1 },
    };
    if (run) {
      const updated = await ExamImportJobModel.updateOne(
        { _id: importJobId, aiJobId: job._id, status: "parsing" },
        resultUpdate
      );
      if (!updated.matchedCount) throw new NotFoundError("Không tìm thấy tác vụ nhập đề đang xử lý.");
    } else {
      await ExamImportJobModel.findByIdAndUpdate(importJobId, resultUpdate);
    }

    return {
      collection: ExamImportJobModel.collection.name,
      id: importJobId,
    };
  } catch (error: unknown) {
    if (run) throw error;
    const maxAttempts = deps?.maxAttempts ?? env.AI_JOB_MAX_ATTEMPTS;
    const currentAttempt = Math.max(1, job.attempts ?? 1);
    const willBeRequeued =
      isRetryableExamImportError(error) && currentAttempt < maxAttempts;

    if (!willBeRequeued) {
      const errorCode =
        error instanceof AppError ? error.errorCode : "IMPORT_PARSE_FAILED";
      const errorMessage =
        error instanceof AppError && error.message
          ? error.message
          : error instanceof Error && error.message
            ? error.message.slice(0, 500)
            : "Không thể phân tích tài liệu đề thi.";

      await ExamImportJobModel.findByIdAndUpdate(importJobId, {
        $set: {
          status: "failed",
          error: {
            code: errorCode,
            message: errorMessage,
          },
        },
      }).catch(() => undefined);
    }

    throw error;
  }
}

export function registerExamImportHandler(
  worker: AiJobWorker = defaultAiJobWorker
): void {
  worker.registerHandler("exam_import_parse", handleExamImportJob);
}
