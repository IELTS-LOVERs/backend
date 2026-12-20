import { Readable } from "node:stream";
import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import {
  clearPresignCache,
  minioClient,
  minioPresignClient,
} from "../../config/minio.js";
import { CollectionModel } from "../collections/collection.model.js";
import { CourseLessonModel } from "../courses/course-lesson.model.js";
import { CourseModel } from "../courses/course.model.js";
import { ExamImportJobModel } from "../exam-import/exam-import-job.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { QuestionModel } from "../questions/question.model.js";
import { SpeakingRecordingModel } from "../speaking/speaking-recording.model.js";
import { UserModel } from "../users/user.model.js";
import { UserVocabularyModel } from "../vocabulary/user-vocabulary.model.js";
import { MediaModel } from "./media.model.js";
import {
  buildMediaObjectKey,
  confirmUpload,
  createAvatarPresignedUpload,
  createPresignedUpload,
  deleteMedia,
  listMedia,
  matchesMagicBytes,
  MAX_AVATAR_BYTES,
  MAX_MEDIA_BYTES,
  sanitizeFilename,
} from "./media.service.js";

function streamFromBytes(bytes: Buffer): Readable {
  return Readable.from([bytes]);
}

afterEach(() => {
  clearPresignCache();
  vi.restoreAllMocks();
});

describe("sanitizeFilename", () => {
  it("replaces spaces and special characters with a dash", () => {
    expect(sanitizeFilename("Listening Part 1.mp3")).toBe("Listening-Part-1.mp3");
    expect(sanitizeFilename("bài thi!!!.wav")).toBe("b-i-thi-.wav");
  });

  it("keeps alphanumeric characters, dots, underscores and dashes", () => {
    expect(sanitizeFilename("part_1-final.mp3")).toBe("part_1-final.mp3");
  });
});

describe("buildMediaObjectKey", () => {
  it("builds a key under uploads/{type}/{YYYY}/{MM} with a uuid and clean name", () => {
    const key = buildMediaObjectKey(
      "audio",
      "Listening Part 1.mp3",
      new Date("2026-09-18T00:00:00.000Z")
    );

    expect(key.startsWith("uploads/audio/2026/09/")).toBe(true);
    expect(key.endsWith("_Listening-Part-1.mp3")).toBe(true);
    expect(key).toMatch(
      /^uploads\/audio\/2026\/09\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_/
    );
  });

  it("uses the image and document type prefixes", () => {
    const imageKey = buildMediaObjectKey("image", "chart.png", new Date("2026-01-05T00:00:00.000Z"));
    const docKey = buildMediaObjectKey("document", "exam.pdf", new Date("2026-01-05T00:00:00.000Z"));

    expect(imageKey.startsWith("uploads/image/2026/01/")).toBe(true);
    expect(docKey.startsWith("uploads/document/2026/01/")).toBe(true);
  });

  it("generates unique keys for the same filename", () => {
    const first = buildMediaObjectKey("audio", "part1.mp3");
    const second = buildMediaObjectKey("audio", "part1.mp3");

    expect(first).not.toBe(second);
  });
});

describe("presignUpload & previewUrl contract", () => {
  const userId = new mongoose.Types.ObjectId().toString();

  it("returns presigned previewUrl when MINIO_BUCKET_POLICY is private and publicUrl when public-read", async () => {
    const originalPolicy = env.MINIO_BUCKET_POLICY;
    try {
      vi.spyOn(MediaModel, "create").mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
      } as never);
      vi.spyOn(minioPresignClient, "presignedPutObject").mockResolvedValue(
        "https://minio.example.com/put-signed"
      );
      vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValue(
        "https://minio.example.com/get-signed?X-Amz-Signature=123"
      );

      (env as { MINIO_BUCKET_POLICY: "private" | "public-read" }).MINIO_BUCKET_POLICY = "private";
      const privateResult = await createPresignedUpload(
        {
          filename: "track.mp3",
          mimeType: "audio/mpeg",
          type: "audio",
          size: 1024,
        },
        userId
      );
      expect(privateResult.previewUrl).toBe(
        "https://minio.example.com/get-signed?X-Amz-Signature=123"
      );
      expect(privateResult.publicUrl).toContain("uploads/audio/");

      (env as { MINIO_BUCKET_POLICY: "private" | "public-read" }).MINIO_BUCKET_POLICY =
        "public-read";
      const publicResult = await createAvatarPresignedUpload(
        {
          filename: "avatar.png",
          mimeType: "image/png",
          size: 512,
        },
        userId
      );
      expect(publicResult.previewUrl).toBe(publicResult.publicUrl);
      expect(publicResult.publicUrl).toContain(`avatars/${userId}/`);
    } finally {
      (env as { MINIO_BUCKET_POLICY: "private" | "public-read" }).MINIO_BUCKET_POLICY =
        originalPolicy;
    }
  });
});

describe("listMedia", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();

  it("filters by uploadedBy for teacher and includes url", async () => {
    const mockMediaDoc = {
      _id: new mongoose.Types.ObjectId(),
      bucket: "ielts-media",
      key: "uploads/audio/test.mp3",
      originalName: "test.mp3",
      mimeType: "audio/mpeg",
      size: 1024,
      type: "audio" as const,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    let capturedQuery: unknown;
    vi.spyOn(MediaModel, "find").mockImplementationOnce((query: unknown) => {
      capturedQuery = query;
      return {
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([mockMediaDoc]),
          }),
        }),
      } as never;
    });
    vi.spyOn(MediaModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValueOnce(
      "https://minio.example.com/ielts-media/uploads/audio/test.mp3?X-Amz-Signature=abc"
    );

    const result = await listMedia(teacherId, "teacher", { page: 1, limit: 20 });
    expect((capturedQuery as Record<string, unknown>).uploadedBy).toBeDefined();
    expect(result.items).toHaveLength(1);
    expect(result.items[0].url).toContain("uploads/audio/test.mp3");
    expect(result.total).toBe(1);
  });

  it("does not filter by uploadedBy for admin", async () => {
    let capturedQuery: unknown;
    vi.spyOn(MediaModel, "find").mockImplementationOnce((query: unknown) => {
      capturedQuery = query;
      return {
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as never;
    });
    vi.spyOn(MediaModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await listMedia("admin-id", "admin", { page: 1, limit: 20 });
    expect((capturedQuery as Record<string, unknown>).uploadedBy).toBeUndefined();
  });
});

describe("confirmUpload (BE-CRIT-02)", () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const mediaId = new mongoose.Types.ObjectId().toString();

  const validSamples: Array<{
    mimeType: string;
    key: string;
    header: Buffer;
    metaContentType?: string;
  }> = [
    {
      mimeType: "image/png",
      key: "uploads/image/2026/10/a.png",
      header: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    },
    {
      mimeType: "image/jpeg",
      key: "uploads/image/2026/10/a.jpg",
      header: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      metaContentType: "image/jpg",
    },
    {
      mimeType: "image/webp",
      key: `avatars/${userId}/a.webp`,
      header: Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1"),
    },
    {
      mimeType: "audio/wav",
      key: "uploads/audio/2026/10/a.wav",
      header: Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1"),
      metaContentType: "audio/x-wav",
    },
    {
      mimeType: "audio/mpeg",
      key: "uploads/audio/2026/10/a.mp3",
      header: Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x21]),
      metaContentType: "audio/mp3",
    },
    {
      mimeType: "audio/mpeg",
      key: "uploads/audio/2026/10/raw.mp3",
      header: Buffer.from([0x00, 0x00, 0xff, 0xfb, 0x90, 0x64]),
      metaContentType: "application/octet-stream",
    },
    {
      mimeType: "application/pdf",
      key: "uploads/document/2026/12/exam.pdf",
      header: Buffer.from("%PDF-1.7\n", "ascii"),
    },
    {
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      key: "uploads/document/2026/12/exam.docx",
      header: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
    },
    {
      mimeType: "audio/ogg",
      key: "uploads/audio/2026/12/voice.ogg",
      header: Buffer.from("OggS\x00\x02", "latin1"),
    },
    {
      mimeType: "audio/webm",
      key: "uploads/audio/2026/12/voice.webm",
      header: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]),
      metaContentType: "audio/webm;codecs=opus",
    },
    {
      mimeType: "audio/mp4",
      key: "uploads/audio/2026/12/voice.m4a",
      header: Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]),
    },
  ];

  it.each(validSamples)(
    "confirms valid $mimeType upload ($key) and updates media.size + previewUrl",
    async ({ mimeType, key, header, metaContentType }) => {
      const media = {
        _id: mediaId,
        uploadedBy: new mongoose.Types.ObjectId(userId),
        key,
        mimeType,
        size: 10,
        status: "pending" as const,
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
      vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
        size: 4096,
        metaData: metaContentType ? { "content-type": metaContentType } : {},
      } as never);
      vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
        streamFromBytes(header) as never
      );
      vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValueOnce(
        `https://minio.example.com/ielts-media/${key}?X-Amz-Signature=ok`
      );

      const result = await confirmUpload(mediaId, userId);

      expect(result.status).toBe("confirmed");
      expect(result.previewUrl).toContain(key);
      expect(media.status).toBe("confirmed");
      expect(media.size).toBe(4096);
      expect(media.save).toHaveBeenCalledTimes(1);
    }
  );

  it("rejects 0-byte objects and removes them from MinIO", async () => {
    const media = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/image/2026/10/empty.png",
      mimeType: "image/png",
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({ size: 0 } as never);
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, media.key);
    expect(media.save).not.toHaveBeenCalled();
  });

  it("rejects avatars exceeding 2MB and uploads exceeding 100MB", async () => {
    const avatar = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: `avatars/${userId}/huge.png`,
      mimeType: "image/png",
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(avatar as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: MAX_AVATAR_BYTES + 1,
    } as never);
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValue(undefined as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, avatar.key);

    const media = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/audio/2026/10/huge.mp3",
      mimeType: "audio/mpeg",
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: MAX_MEDIA_BYTES + 1,
    } as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, media.key);
  });

  it("rejects mismatched stat content-type header and removes object", async () => {
    const media = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/image/2026/10/fake.png",
      mimeType: "image/png",
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 512,
      metaData: { "content-type": "text/html; charset=utf-8" },
    } as never);
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, media.key);
    expect(media.save).not.toHaveBeenCalled();
  });

  it("rejects spoofed HTML/SVG payload masquerading as PNG or MP3 and removes object", async () => {
    const media = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: `avatars/${userId}/xss.png`,
      mimeType: "image/png",
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 128,
      metaData: { "content-type": "image/png" },
    } as never);
    vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
      streamFromBytes(Buffer.from("<svg onload=alert(1)>")) as never
    );
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, media.key);
    expect(media.save).not.toHaveBeenCalled();
  });

  it("rejects spoofed ID3 prefix and UTF-16 LE BOM for audio/mpeg uploads", async () => {
    expect(matchesMagicBytes("audio/mpeg", Buffer.from("ID3<svg onload=alert(1)>"))).toBe(false);
    expect(
      matchesMagicBytes(
        "audio/mpeg",
        Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x73, 0x00, 0x63, 0x00, 0x72, 0x00])
      )
    ).toBe(false);
    expect(
      matchesMagicBytes(
        "audio/mpeg",
        Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10])
      )
    ).toBe(true);
    expect(matchesMagicBytes("audio/mpeg", Buffer.from([0xff, 0xfb, 0x90, 0x64]))).toBe(true);

    const media = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/audio/2026/10/spoof.mp3",
      mimeType: "audio/mpeg",
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 64,
      metaData: { "content-type": "audio/mpeg" },
    } as never);
    vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
      streamFromBytes(Buffer.from("ID3<svg onload=alert(1)>")) as never
    );
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, media.key);
    expect(media.save).not.toHaveBeenCalled();
  });

  it("rejects disguised PDF/DOCX/OGG/WEBM/MP4 magic bytes with MEDIA_INVALID_FILE", async () => {
    expect(matchesMagicBytes("application/pdf", Buffer.from("<html>not-pdf</html>"))).toBe(false);
    expect(
      matchesMagicBytes(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Buffer.from("%PDF-1.7")
      )
    ).toBe(false);
    expect(matchesMagicBytes("audio/ogg", Buffer.from("RIFF\x24\x00\x00\x00WAVE"))).toBe(false);
    expect(matchesMagicBytes("audio/webm", Buffer.from("OggS\x00\x02"))).toBe(false);
    expect(matchesMagicBytes("audio/mp4", Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(false);

    const media = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/document/2026/12/disguised.pdf",
      mimeType: "application/pdf",
      type: "document" as const,
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 1024,
      metaData: { "content-type": "application/pdf" },
    } as never);
    vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
      streamFromBytes(Buffer.from("<script>alert(1)</script>")) as never
    );
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);

    let caught: unknown;
    try {
      await confirmUpload(mediaId, userId);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BadRequestError);
    expect((caught as BadRequestError).errorCode).toBe("MEDIA_INVALID_FILE");
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, media.key);
    expect(media.save).not.toHaveBeenCalled();
  });

  it.each([
    {
      mimeType: "application/pdf",
      type: "document" as const,
      key: "uploads/document/2026/12/malware.pdf",
      spoofedBytes: Buffer.from("MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff", "latin1"),
    },
    {
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      type: "document" as const,
      key: "uploads/document/2026/12/malware.docx",
      spoofedBytes: Buffer.from("MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff", "latin1"),
    },
    {
      mimeType: "audio/webm",
      type: "audio" as const,
      key: "uploads/audio/2026/12/malware.webm",
      spoofedBytes: Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0xde, 0xad, 0xbe, 0xef]),
    },
    {
      mimeType: "audio/mp4",
      type: "audio" as const,
      key: "uploads/audio/2026/12/malware.mp4",
      spoofedBytes: Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]),
    },
    {
      mimeType: "audio/ogg",
      type: "audio" as const,
      key: "uploads/audio/2026/12/malware.ogg",
      spoofedBytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
    },
  ])(
    "rejects .exe/random bytes claiming $mimeType in confirmUpload with MEDIA_INVALID_FILE",
    async ({ mimeType, type, key, spoofedBytes }) => {
      const media = {
        _id: mediaId,
        uploadedBy: new mongoose.Types.ObjectId(userId),
        key,
        mimeType,
        type,
        status: "pending" as const,
        save: vi.fn(),
      };
      vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(media as never);
      vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
        size: 2048,
        metaData: { "content-type": mimeType },
      } as never);
      vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
        streamFromBytes(spoofedBytes) as never
      );
      const removeSpy = vi
        .spyOn(minioClient, "removeObject")
        .mockResolvedValueOnce(undefined as never);

      await expect(confirmUpload(mediaId, userId)).rejects.toMatchObject({
        errorCode: "MEDIA_INVALID_FILE",
        statusCode: 400,
      });
      expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, key);
      expect(media.save).not.toHaveBeenCalled();
    }
  );

  it("enforces 10MB image and 20MB document size caps (including docx) in confirmUpload and presignUpload", async () => {
    await expect(
      createPresignedUpload(
        {
          filename: "huge.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          type: "document",
          size: 20 * 1024 * 1024 + 1,
        },
        userId
      )
    ).rejects.toThrow(BadRequestError);

    const docxMedia = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/document/2026/12/huge.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      type: "document" as const,
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(docxMedia as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 20 * 1024 * 1024 + 1,
    } as never);
    const removeSpyDocx = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);
    await expect(confirmUpload(mediaId, userId)).rejects.toMatchObject({
      errorCode: "MEDIA_INVALID_FILE",
      statusCode: 400,
    });
    expect(removeSpyDocx).toHaveBeenCalledWith(env.MINIO_BUCKET, docxMedia.key);
    await expect(
      createPresignedUpload(
        {
          filename: "huge.pdf",
          mimeType: "application/pdf",
          type: "document",
          size: 20 * 1024 * 1024 + 1,
        },
        userId
      )
    ).rejects.toThrow(BadRequestError);

    const docMedia = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/document/2026/12/huge.pdf",
      mimeType: "application/pdf",
      type: "document" as const,
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(docMedia as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 20 * 1024 * 1024 + 1,
    } as never);
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, docMedia.key);

    const imgMedia = {
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(userId),
      key: "uploads/image/2026/12/huge.webp",
      mimeType: "image/webp",
      type: "image" as const,
      status: "pending" as const,
      save: vi.fn(),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(imgMedia as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 10 * 1024 * 1024 + 1,
    } as never);
    removeSpy.mockResolvedValueOnce(undefined as never);

    await expect(confirmUpload(mediaId, userId)).rejects.toThrow(BadRequestError);
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, imgMedia.key);
  });
});

describe("deleteMedia", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const strangerId = new mongoose.Types.ObjectId().toString();
  const mediaId = new mongoose.Types.ObjectId().toString();

  it("throws ForbiddenError when non-owner teacher attempts to delete", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "test.mp3",
    } as never);

    await expect(deleteMedia(mediaId, strangerId, "teacher")).rejects.toThrow(ForbiddenError);
  });

  it("removes object from minio and deletes record when owner deletes", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "test.mp3",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValue(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserModel, "exists").mockResolvedValue(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValue(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValue(null);
    vi.spyOn(ExamImportJobModel, "exists").mockResolvedValue(null);
    vi.spyOn(CourseModel, "exists").mockResolvedValue(null);
    vi.spyOn(CourseLessonModel, "exists").mockResolvedValue(null);
    vi.spyOn(minioClient, "removeObject").mockResolvedValueOnce(undefined as never);
    const deleteSpy = vi.spyOn(MediaModel, "findByIdAndDelete").mockResolvedValueOnce({} as never);

    await deleteMedia(mediaId, teacherId, "teacher");
    expect(minioClient.removeObject).toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledWith(mediaId);
  });

  it("blocks deletion when the media is referenced by a question", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "test.mp3",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(ExamModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserModel, "exists").mockResolvedValue(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValue(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValue(null);
    const removeSpy = vi.spyOn(minioClient, "removeObject");
    const deleteSpy = vi.spyOn(MediaModel, "findByIdAndDelete");

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toThrow(BadRequestError);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("blocks deletion when the media is referenced by an exam section or banner", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/10/banner.png",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValue(null);
    const examExists = vi.spyOn(ExamModel, "exists").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(UserModel, "exists").mockResolvedValue(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValue(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValue(null);

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toThrow(/đang được/);
    expect(JSON.stringify(examExists.mock.calls.at(-1)?.[0])).toContain("bannerUrl");
  });

  it("blocks deletion when the media is used as a user avatar or collection banner (BE-HIGH-08)", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: `avatars/${teacherId}/avatar.png`,
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValue(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserModel, "exists").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(CollectionModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValue(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValue(null);

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toThrow(BadRequestError);

    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/10/col.png",
    } as never);
    vi.spyOn(UserModel, "exists").mockResolvedValue(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toThrow(BadRequestError);
  });

  it("includes group-level config.imageMediaId in the in-use check", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "test.png",
    } as never);
    const questionExists = vi.spyOn(QuestionModel, "exists").mockResolvedValue(null);
    const examExists = vi.spyOn(ExamModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserModel, "exists").mockResolvedValue(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValue(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValue(null);
    vi.spyOn(ExamImportJobModel, "exists").mockResolvedValue(null);
    vi.spyOn(CourseModel, "exists").mockResolvedValue(null);
    vi.spyOn(CourseLessonModel, "exists").mockResolvedValue(null);
    vi.spyOn(minioClient, "removeObject").mockResolvedValueOnce(undefined as never);
    vi.spyOn(MediaModel, "findByIdAndDelete").mockResolvedValueOnce({} as never);

    await deleteMedia(mediaId, teacherId, "teacher");

    expect(JSON.stringify(questionExists.mock.calls.at(-1)?.[0])).toContain(
      "config.imageMediaId"
    );
    expect(JSON.stringify(examExists.mock.calls.at(-1)?.[0])).toContain(
      "sections.questionGroups.config.imageMediaId"
    );
  });

  it("blocks deletion when media is referenced by Exam.postSubmissionResources", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/10/solution-doc.png",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValue(null);
    const examExists = vi.spyOn(ExamModel, "exists").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(UserModel, "exists").mockResolvedValue(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValue(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValue(null);
    const removeSpy = vi.spyOn(minioClient, "removeObject");

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toThrow(BadRequestError);
    expect(removeSpy).not.toHaveBeenCalled();
    const queryStr = JSON.stringify(examExists.mock.calls.at(-1)?.[0]);
    expect(queryStr).toContain("postSubmissionResources.solutionVideoUrl");
    expect(queryStr).toContain("postSubmissionResources.solutionDocumentUrl");
  });

  it("blocks deletion with 400 MEDIA_IN_USE when referenced by Exam.richMediaIds, Question.richMediaIds, solutionDocumentMediaId, or vocabularyItems", async () => {
    // 1. Referenced in Exam.richMediaIds / solutionDocumentMediaId / vocabularyItems
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/12/passage-img.png",
    } as never);
    const questionExists = vi.spyOn(QuestionModel, "exists").mockResolvedValue(null);
    const examExists = vi.spyOn(ExamModel, "exists").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(UserModel, "exists").mockResolvedValue(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValue(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValue(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValue(null);

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });

    const examQueryStr = JSON.stringify(examExists.mock.calls.at(-1)?.[0]);
    expect(examQueryStr).toContain("richMediaIds");
    expect(examQueryStr).toContain("postSubmissionResources.solutionDocumentMediaId");
    expect(examQueryStr).toContain("postSubmissionResources.vocabularyItems.audioMediaId");
    expect(examQueryStr).toContain("postSubmissionResources.vocabularyItems.imageMediaId");

    const questionQueryStr = JSON.stringify(questionExists.mock.calls.at(-1)?.[0]);
    expect(questionQueryStr).toContain("richMediaIds");

    // 2. Referenced in Question.richMediaIds
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/12/bank-exp-img.png",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
  });

  it("blocks deletion with 400 MEDIA_IN_USE when referenced by UserVocabulary audioMediaId or imageMediaId", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/audio/vocab-card.mp3",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    const vocabExists = vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    const removeSpy = vi.spyOn(minioClient, "removeObject");

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
    expect(removeSpy).not.toHaveBeenCalled();
    const queryStr = JSON.stringify(vocabExists.mock.calls.at(-1)?.[0]);
    expect(queryStr).toContain("audioMediaId");
    expect(queryStr).toContain("imageMediaId");
  });

  it("blocks deletion with 400 MEDIA_IN_USE when referenced by SpeakingRecording", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "recordings/s1/a1/q1/take1.webm",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);
    const recExists = vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });
    const removeSpy = vi.spyOn(minioClient, "removeObject");

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(recExists.mock.calls.at(-1)?.[0])).toContain("isSelected");
  });

  it("blocks deletion with 409 MEDIA_IN_USE when referenced by a non-committed ExamImportJob", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/document/2026/12/import.pdf",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    const importExists = vi.spyOn(ExamImportJobModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });
    const removeSpy = vi.spyOn(minioClient, "removeObject");
    const deleteSpy = vi.spyOn(MediaModel, "findByIdAndDelete");

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 409,
    });
    expect(removeSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    const queryStr = JSON.stringify(importExists.mock.calls.at(-1)?.[0]);
    expect(queryStr).toContain("source.mediaId");
    expect(queryStr).toContain("source.mediaIds");
    expect(queryStr).toContain("committed");
  });

  it("blocks deletion with 400 MEDIA_IN_USE when referenced by Course coverMediaId or CourseLesson documents.mediaId", async () => {
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/12/course-cover.png",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamImportJobModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CourseModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });
    vi.spyOn(CourseLessonModel, "exists").mockResolvedValueOnce(null);
    const removeSpy = vi.spyOn(minioClient, "removeObject");

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
    expect(removeSpy).not.toHaveBeenCalled();

    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/document/2026/12/course-handout.pdf",
    } as never);
    vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamImportJobModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CourseModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CourseLessonModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    });

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it("blocks deletion with 400 MEDIA_IN_USE when referenced in Course.descriptionDoc or CourseLesson.summaryDoc and allows when only unrelated rich docs exist", async () => {
    const otherMediaId = new mongoose.Types.ObjectId().toString();

    const setupNonCourseNulls = () => {
      vi.spyOn(QuestionModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(ExamModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(UserModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(CollectionModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(UserVocabularyModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(ExamImportJobModel, "exists").mockResolvedValueOnce(null);
    };

    // 1. Referenced inside nested Course.descriptionDoc
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/12/course-desc.png",
    } as never);
    setupNonCourseNulls();
    vi.spyOn(CourseModel, "exists")
      .mockResolvedValueOnce(null) // coverMediaId
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }); // descriptionDoc != null
    vi.spyOn(CourseLessonModel, "exists").mockResolvedValue(null);
    vi.spyOn(CourseModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockReturnValueOnce({ cursor: () => [
          {
            _id: new mongoose.Types.ObjectId(),
            descriptionDoc: {
              type: "doc",
              content: [
                {
                  type: "bulletList",
                  content: [
                    {
                      type: "listItem",
                      content: [{ type: "image", attrs: { mediaId } }],
                    },
                  ],
                },
              ],
            },
          },
        ] }),
      }),
    } as never);
    const removeSpy = vi.spyOn(minioClient, "removeObject");

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
    expect(removeSpy).not.toHaveBeenCalled();

    // 2. Referenced inside CourseLesson.summaryDoc
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/12/lesson-summary.png",
    } as never);
    setupNonCourseNulls();
    vi.spyOn(CourseModel, "exists").mockResolvedValue(null);
    vi.spyOn(CourseLessonModel, "exists")
      .mockResolvedValueOnce(null) // documents.mediaId
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }); // summaryDoc != null
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockReturnValueOnce({ cursor: () => [
          {
            _id: new mongoose.Types.ObjectId(),
            summaryDoc: {
              type: "doc",
              content: [{ type: "image", attrs: { mediaId } }],
            },
          },
        ] }),
      }),
    } as never);

    await expect(deleteMedia(mediaId, teacherId, "teacher")).rejects.toMatchObject({
      errorCode: "MEDIA_IN_USE",
      statusCode: 400,
    });
    expect(removeSpy).not.toHaveBeenCalled();

    // 3. Unrelated descriptionDoc / summaryDoc (different mediaId) -> allows deletion
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      uploadedBy: new mongoose.Types.ObjectId(teacherId),
      key: "uploads/image/2026/12/unused.png",
    } as never);
    setupNonCourseNulls();
    vi.spyOn(CourseModel, "exists")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });
    vi.spyOn(CourseLessonModel, "exists")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });
    vi.spyOn(CourseModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockReturnValueOnce({ cursor: () => [
          {
            _id: new mongoose.Types.ObjectId(),
            descriptionDoc: {
              type: "doc",
              content: [{ type: "image", attrs: { mediaId: otherMediaId } }],
            },
          },
        ] }),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockReturnValueOnce({ cursor: () => [
          {
            _id: new mongoose.Types.ObjectId(),
            summaryDoc: {
              type: "doc",
              content: [{ type: "image", attrs: { mediaId: otherMediaId } }],
            },
          },
        ] }),
      }),
    } as never);
    vi.spyOn(minioClient, "removeObject").mockResolvedValueOnce(undefined as never);
    const deleteSpy = vi.spyOn(MediaModel, "findByIdAndDelete").mockResolvedValueOnce({} as never);

    await deleteMedia(mediaId, teacherId, "teacher");
    expect(deleteSpy).toHaveBeenCalledWith(mediaId);
  });
});
