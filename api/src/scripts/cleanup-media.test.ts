import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env.js";
import { minioClient } from "../config/minio.js";
import { CollectionModel } from "../modules/collections/collection.model.js";
import { CourseLessonModel } from "../modules/courses/course-lesson.model.js";
import { CourseModel } from "../modules/courses/course.model.js";
import { ExamImportJobModel } from "../modules/exam-import/exam-import-job.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";
import { MediaModel } from "../modules/media/media.model.js";
import { QuestionModel } from "../modules/questions/question.model.js";
import { SpeakingRecordingModel } from "../modules/speaking/speaking-recording.model.js";
import { UserModel } from "../modules/users/user.model.js";
import { UserVocabularyModel } from "../modules/vocabulary/user-vocabulary.model.js";
import {
  cleanupFailedExamImportJobs,
  cleanupOrphanMedia,
  runCleanupMedia,
} from "./cleanup-media.js";

function asyncCursor<T>(items: T[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) {
        yield item;
      }
    },
  };
}

function mockCursorQuery<T>(items: T[]) {
  return {
    select: vi.fn().mockReturnValue({
      lean: vi.fn().mockReturnValue({
        cursor: vi.fn().mockReturnValue(asyncCursor(items)),
      }),
    }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cleanup-media script (BE-HIGH-08)", () => {
  it("supports --dry-run without deleting from MinIO or MongoDB", async () => {
    const staleId = new mongoose.Types.ObjectId();
    const staleRecId = new mongoose.Types.ObjectId();
    const failedImportId = new mongoose.Types.ObjectId();
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: staleId, key: "uploads/audio/old.mp3" }]),
      }),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: staleRecId }]),
      }),
    } as never);
    vi.spyOn(ExamImportJobModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { _id: failedImportId, extracted: { storageKey: `imports/${failedImportId.toString()}/extracted.json` } },
        ]),
      }),
    } as never);
    const removeSpy = vi.spyOn(minioClient, "removeObjects");
    const deleteSpy = vi.spyOn(MediaModel, "deleteMany");
    const recDeleteSpy = vi.spyOn(SpeakingRecordingModel, "deleteMany");
    const importDeleteSpy = vi.spyOn(ExamImportJobModel, "deleteMany");

    const result = await runCleanupMedia({ dryRun: true, orphans: false });

    expect(result.pending).toEqual({ matched: 1, deleted: 0, dryRun: true });
    expect(result.staleSpeakingRecordings).toEqual({ matched: 1, deleted: 0, dryRun: true });
    expect(result.failedExamImportJobs).toEqual({ matched: 1, deleted: 0, dryRun: true });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(recDeleteSpy).not.toHaveBeenCalled();
    expect(importDeleteSpy).not.toHaveBeenCalled();
  });

  it("preserves active avatars, question/exam media, speaking recordings, vocab media, exam/collection banners and deletes only unreferenced confirmed orphans", async () => {
    const avatarId = new mongoose.Types.ObjectId();
    const questionMediaId = new mongoose.Types.ObjectId();
    const examAudioId = new mongoose.Types.ObjectId();
    const vocabAudioId = new mongoose.Types.ObjectId();
    const speakingRecMediaId = new mongoose.Types.ObjectId();
    const importDocMediaId = new mongoose.Types.ObjectId();
    const importImgMediaId = new mongoose.Types.ObjectId();
    const introAudioId = new mongoose.Types.ObjectId();
    const sampleAudioId = new mongoose.Types.ObjectId();
    const courseCoverId = new mongoose.Types.ObjectId();
    const coursePdfId = new mongoose.Types.ObjectId();
    const orphanId = new mongoose.Types.ObjectId();

    const examBannerKey = "uploads/image/2026/10/exam-banner.png";
    const colBannerKey = "uploads/image/2026/10/col-banner.png";
    const orphanKey = "uploads/audio/2026/09/orphan.mp3";

    vi.spyOn(UserModel, "find").mockReturnValueOnce(
      mockCursorQuery([{ avatarMediaId: avatarId }]) as never
    );
    vi.spyOn(QuestionModel, "find").mockReturnValueOnce(
      mockCursorQuery([{ questions: [{ mediaIds: [questionMediaId] }] }]) as never
    );
    vi.spyOn(ExamModel, "find").mockReturnValueOnce(
      mockCursorQuery([
        {
          listeningAudioMediaId: examAudioId,
          bannerUrl: `${env.PUBLIC_MEDIA_URL}/${examBannerKey}?X-Amz-Signature=old`,
          sections: [
            {
              questionGroups: [
                {
                  config: { introAudioMediaId: introAudioId },
                  questions: [{ speakingSupport: { sampleAnswerAudioMediaId: sampleAudioId } }],
                },
              ],
            },
          ],
        },
      ]) as never
    );
    vi.spyOn(CollectionModel, "find").mockReturnValueOnce(
      mockCursorQuery([
        { bannerUrl: `${env.PUBLIC_MEDIA_URL}/${colBannerKey}` },
      ]) as never
    );
    vi.spyOn(UserVocabularyModel, "find").mockReturnValueOnce(
      mockCursorQuery([{ audioMediaId: vocabAudioId }]) as never
    );
    vi.spyOn(SpeakingRecordingModel, "find").mockReturnValueOnce(
      mockCursorQuery([{ mediaId: speakingRecMediaId }]) as never
    );
    vi.spyOn(ExamImportJobModel, "find").mockReturnValueOnce(
      mockCursorQuery([
        { source: { mediaId: importDocMediaId } },
        { source: { mediaIds: [importImgMediaId] } },
      ]) as never
    );
    vi.spyOn(CourseModel, "find").mockReturnValueOnce(
      mockCursorQuery([{ coverMediaId: courseCoverId }]) as never
    );
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce(
      mockCursorQuery([{ documents: [{ mediaId: coursePdfId }] }]) as never
    );

    vi.spyOn(MediaModel, "find").mockReturnValueOnce(
      mockCursorQuery([
        { _id: avatarId, key: "avatars/u1/pic.png" },
        { _id: questionMediaId, key: "uploads/image/q.png" },
        { _id: examAudioId, key: "uploads/audio/e.mp3" },
        { _id: vocabAudioId, key: "uploads/audio/vocab.mp3" },
        { _id: speakingRecMediaId, key: "recordings/s1/a1/q1/1.webm" },
        { _id: importDocMediaId, key: "uploads/document/import.pdf" },
        { _id: importImgMediaId, key: "uploads/image/import-page.png" },
        { _id: introAudioId, key: "uploads/audio/intro.mp3" },
        { _id: sampleAudioId, key: "uploads/audio/sample.mp3" },
        { _id: courseCoverId, key: "uploads/image/course-cover.png" },
        { _id: coursePdfId, key: "uploads/document/course-pdf.pdf" },
        { _id: new mongoose.Types.ObjectId(), key: examBannerKey },
        { _id: new mongoose.Types.ObjectId(), key: colBannerKey },
        { _id: orphanId, key: orphanKey },
      ]) as never
    );

    const removeSpy = vi
      .spyOn(minioClient, "removeObjects")
      .mockResolvedValueOnce(undefined as never);
    const deleteSpy = vi
      .spyOn(MediaModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);

    const result = await cleanupOrphanMedia({ dryRun: false });

    expect(result).toEqual({ matched: 1, deleted: 1, dryRun: false });
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, [orphanKey]);
    expect(deleteSpy).toHaveBeenCalledWith({ _id: { $in: [orphanId] } });
  });

  it("purges failed ExamImportJob records older than 30 days and cleans up their extracted S3 objects", async () => {
    const failedJobId = new mongoose.Types.ObjectId();
    const storageKey = `imports/${failedJobId.toString()}/extracted.json`;

    const findSpy = vi.spyOn(ExamImportJobModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: failedJobId, extracted: { storageKey } }]),
      }),
    } as never);
    const removeSpy = vi
      .spyOn(minioClient, "removeObjects")
      .mockResolvedValueOnce(undefined as never);
    const deleteSpy = vi
      .spyOn(ExamImportJobModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);

    const now = Date.UTC(2026, 11, 31, 0, 0, 0);
    const result = await cleanupFailedExamImportJobs({ dryRun: false, now });

    expect(result).toEqual({ matched: 1, deleted: 1, dryRun: false });
    expect(findSpy).toHaveBeenCalledWith({
      status: "failed",
      updatedAt: { $lt: new Date(now - 30 * 24 * 60 * 60 * 1000) },
    });
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, [storageKey]);
    expect(deleteSpy).toHaveBeenCalledWith({ _id: { $in: [failedJobId] } });
  });
});
