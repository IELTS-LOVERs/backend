import { describe, expect, it } from "vitest";
import {
  ListMediaSchema,
  MediaIdParamSchema,
  PresignUploadSchema,
} from "./media.validation.js";

describe("media.validation", () => {
  describe("PresignUploadSchema", () => {
    it("accepts matching audio, image, and document type/mimeType pairs within size caps", () => {
      const validCases = [
        { filename: "listening.mp3", mimeType: "audio/mpeg", type: "audio", size: 1024 },
        { filename: "recording.webm", mimeType: "audio/webm", type: "audio", size: 1024 },
        { filename: "voice.ogg", mimeType: "audio/ogg", type: "audio", size: 1024 },
        { filename: "voice.m4a", mimeType: "audio/mp4", type: "audio", size: 100 * 1024 * 1024 },
        { filename: "chart.png", mimeType: "image/png", type: "image", size: 2048 },
        { filename: "diagram.webp", mimeType: "image/webp", type: "image", size: 10 * 1024 * 1024 },
        { filename: "exam.pdf", mimeType: "application/pdf", type: "document", size: 20 * 1024 * 1024 },
        {
          filename: "exam.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          type: "document",
          size: 4096,
        },
      ];

      for (const body of validCases) {
        expect(PresignUploadSchema.safeParse({ body }).success).toBe(true);
      }
    });

    it("rejects mismatched type and mimeType", () => {
      const audioWithImageMime = PresignUploadSchema.safeParse({
        body: {
          filename: "chart.png",
          mimeType: "image/png",
          type: "audio",
          size: 1024,
        },
      });
      expect(audioWithImageMime.success).toBe(false);

      const imageWithAudioMime = PresignUploadSchema.safeParse({
        body: {
          filename: "track.mp3",
          mimeType: "audio/mpeg",
          type: "image",
          size: 1024,
        },
      });
      expect(imageWithAudioMime.success).toBe(false);

      const docWithImageMime = PresignUploadSchema.safeParse({
        body: {
          filename: "chart.webp",
          mimeType: "image/webp",
          type: "document",
          size: 1024,
        },
      });
      expect(docWithImageMime.success).toBe(false);

      const imageWithPdfMime = PresignUploadSchema.safeParse({
        body: {
          filename: "exam.pdf",
          mimeType: "application/pdf",
          type: "image",
          size: 1024,
        },
      });
      expect(imageWithPdfMime.success).toBe(false);
    });

    it("enforces per-type size caps (10MB image, 20MB document, 100MB audio)", () => {
      expect(
        PresignUploadSchema.safeParse({
          body: {
            filename: "big.webp",
            mimeType: "image/webp",
            type: "image",
            size: 10 * 1024 * 1024 + 1,
          },
        }).success
      ).toBe(false);

      expect(
        PresignUploadSchema.safeParse({
          body: {
            filename: "big.pdf",
            mimeType: "application/pdf",
            type: "document",
            size: 20 * 1024 * 1024 + 1,
          },
        }).success
      ).toBe(false);

      expect(
        PresignUploadSchema.safeParse({
          body: {
            filename: "big.ogg",
            mimeType: "audio/ogg",
            type: "audio",
            size: 100 * 1024 * 1024 + 1,
          },
        }).success
      ).toBe(false);
    });
  });

  describe("ListMediaSchema", () => {
    it("accepts audio, image, and document type query filters", () => {
      expect(ListMediaSchema.safeParse({ query: { type: "document" } }).success).toBe(true);
      expect(ListMediaSchema.safeParse({ query: { type: "audio" } }).success).toBe(true);
      expect(ListMediaSchema.safeParse({ query: { type: "image" } }).success).toBe(true);
      expect(ListMediaSchema.safeParse({ query: { type: "video" } }).success).toBe(false);
    });
  });

  describe("MediaIdParamSchema", () => {
    it("accepts 24-hex ObjectId and rejects invalid ids", () => {
      expect(
        MediaIdParamSchema.safeParse({
          params: { id: "65f1a2b3c4d5e6f7a8b9c0d1" },
        }).success
      ).toBe(true);

      expect(
        MediaIdParamSchema.safeParse({
          params: { id: "not-an-object-id" },
        }).success
      ).toBe(false);
    });
  });
});
