import type { Response } from "express";
import { AppError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import { MediaModel } from "../media/media.model.js";
import { sanitizeFilename } from "../media/media.service.js";
import {
  resolveLessonAccessOrThrow,
  type CourseActor,
} from "./course.service.js";

export async function streamProtectedCoursePdf(params: {
  slug: string;
  lessonId: string;
  docId: string;
  actor: CourseActor;
  res: Response;
}): Promise<void> {
  const { targetState } = await resolveLessonAccessOrThrow({
    slug: params.slug,
    lessonId: params.lessonId,
    actor: params.actor,
    requireAuthEvenOnPreview: true,
  });

  const doc = (targetState.lesson.documents ?? []).find(
    (d) => d._id.toString() === params.docId
  );
  if (!doc) {
    throw new AppError(404, "COURSE_PDF_NOT_FOUND", "Không tìm thấy tài liệu PDF.");
  }

  const media = (await MediaModel.findById(doc.mediaId)
    .select("key type mimeType originalName status")
    .lean()) as {
    key?: string;
    type?: string;
    mimeType?: string;
    originalName?: string;
    status?: string;
  } | null;

  if (
    !media?.key ||
    media.status !== "confirmed" ||
    media.type !== "document" ||
    media.mimeType !== "application/pdf"
  ) {
    throw new AppError(404, "COURSE_PDF_NOT_FOUND", "Không tìm thấy tệp tài liệu PDF.");
  }

  let stream: Awaited<ReturnType<typeof minioClient.getObject>>;
  try {
    stream = await minioClient.getObject(env.MINIO_BUCKET, media.key);
  } catch (err) {
    logger.warn("courses.pdf_get_object_failed", {
      docId: params.docId,
      key: media.key,
      message: err instanceof Error ? err.message : String(err),
    });
    throw new AppError(404, "COURSE_PDF_NOT_FOUND", "Không tìm thấy tệp tài liệu PDF.");
  }
  const safeName = sanitizeFilename(media.originalName || `${doc.title}.pdf`);

  params.res.setHeader("Content-Type", "application/pdf");
  params.res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
  params.res.setHeader("Cache-Control", "private, no-store");
  params.res.setHeader("X-Content-Type-Options", "nosniff");

  await new Promise<void>((resolve, reject) => {
    stream.on("error", (err: unknown) => {
      logger.warn("courses.pdf_stream_error", {
        docId: params.docId,
        message: err instanceof Error ? err.message : String(err),
      });
      if (!params.res.headersSent) {
        reject(new AppError(404, "COURSE_PDF_NOT_FOUND", "Không thể đọc tệp PDF."));
      } else {
        params.res.destroy();
        resolve();
      }
    });
    params.res.on("close", () => resolve());
    stream.on("end", () => resolve());
    stream.pipe(params.res);
  });
}
