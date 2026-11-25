import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../config/env.js";
import { minioClient } from "../config/minio.js";
import { CollectionModel } from "../modules/collections/collection.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";
import { MediaModel } from "../modules/media/media.model.js";
import { QuestionModel } from "../modules/questions/question.model.js";
import { UserModel } from "../modules/users/user.model.js";
import { cleanupOrphanMedia, runCleanupMedia } from "./cleanup-media.js";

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
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: staleId, key: "uploads/audio/old.mp3" }]),
      }),
    } as never);
    const removeSpy = vi.spyOn(minioClient, "removeObjects");
    const deleteSpy = vi.spyOn(MediaModel, "deleteMany");

    const result = await runCleanupMedia({ dryRun: true, orphans: false });

    expect(result.pending).toEqual({ matched: 1, deleted: 0, dryRun: true });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("preserves active avatars, question/exam media, exam/collection banners and deletes only unreferenced confirmed orphans", async () => {
    const avatarId = new mongoose.Types.ObjectId();
    const questionMediaId = new mongoose.Types.ObjectId();
    const examAudioId = new mongoose.Types.ObjectId();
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
        },
      ]) as never
    );
    vi.spyOn(CollectionModel, "find").mockReturnValueOnce(
      mockCursorQuery([
        { bannerUrl: `${env.PUBLIC_MEDIA_URL}/${colBannerKey}` },
      ]) as never
    );

    vi.spyOn(MediaModel, "find").mockReturnValueOnce(
      mockCursorQuery([
        { _id: avatarId, key: "avatars/u1/pic.png" },
        { _id: questionMediaId, key: "uploads/image/q.png" },
        { _id: examAudioId, key: "uploads/audio/e.mp3" },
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
});
