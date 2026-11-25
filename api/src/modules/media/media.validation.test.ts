import { describe, expect, it } from "vitest";
import { MediaIdParamSchema, PresignUploadSchema } from "./media.validation.js";

describe("media.validation", () => {
  describe("PresignUploadSchema", () => {
    it("accepts matching audio and image type/mimeType pairs", () => {
      expect(
        PresignUploadSchema.safeParse({
          body: {
            filename: "listening.mp3",
            mimeType: "audio/mpeg",
            type: "audio",
            size: 1024,
          },
        }).success
      ).toBe(true);

      expect(
        PresignUploadSchema.safeParse({
          body: {
            filename: "chart.png",
            mimeType: "image/png",
            type: "image",
            size: 2048,
          },
        }).success
      ).toBe(true);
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
