import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../common/utils/logger.js";
import {
  buildPublicReadPolicy,
  clearPresignCache,
  getPresignCacheSize,
  mediaKeyFromUrl,
  minioPresignClient,
  normalizeBannerUrl,
  PRESIGN_CACHE_MAX_SIZE,
  PRESIGN_CACHE_TTL_MS,
  presignGetObject,
  resolvePresignConnection,
  toStoredBannerUrl,
} from "./minio.js";
import { env } from "./env.js";

afterEach(() => {
  clearPresignCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("resolvePresignConnection (I-2)", () => {
  it("falls back to the internal endpoint when no public config is provided", () => {
    const result = resolvePresignConnection({
      endpoint: "minio",
      port: 9000,
      useSSL: false,
    });

    expect(result).toEqual({ endPoint: "minio", port: 9000, useSSL: false });
  });

  it("overrides host, port and ssl independently for browser-facing URLs", () => {
    const result = resolvePresignConnection({
      endpoint: "minio",
      port: 9000,
      useSSL: false,
      publicEndpoint: "media.example.com",
      publicPort: 443,
      publicUseSSL: true,
    });

    expect(result).toEqual({ endPoint: "media.example.com", port: 443, useSSL: true });
  });

  it("supports partial overrides (host only)", () => {
    const result = resolvePresignConnection({
      endpoint: "minio",
      port: 9000,
      useSSL: false,
      publicEndpoint: "media.example.com",
    });

    expect(result).toEqual({ endPoint: "media.example.com", port: 9000, useSSL: false });
  });
});

describe("buildPublicReadPolicy", () => {
  it("allows anonymous GetObject on every key and nothing else", () => {
    const policy = JSON.parse(buildPublicReadPolicy("ielts-media"));

    expect(policy.Statement).toHaveLength(1);
    expect(policy.Statement[0].Effect).toBe("Allow");
    expect(policy.Statement[0].Action).toEqual(["s3:GetObject"]);
    expect(policy.Statement[0].Resource).toEqual(["arn:aws:s3:::ielts-media/*"]);
  });
});

describe("mediaKeyFromUrl", () => {
  const key = "uploads/image/2026/10/abc_banner.png";

  it("extracts the key from a static public URL", () => {
    expect(
      mediaKeyFromUrl(`https://s3ielts.lowng.dev/ielts-media/${key}`)
    ).toBe(key);
  });

  it("drops presigned query strings, including expired ones", () => {
    expect(
      mediaKeyFromUrl(
        `https://s3ielts.lowng.dev/ielts-media/${key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef&X-Amz-Expires=900`
      )
    ).toBe(key);
  });

  it("handles path-style dev URLs and percent-encoded names", () => {
    expect(
      mediaKeyFromUrl("http://localhost:9010/ielts-media/uploads/image/2026/10/a%20b.png")
    ).toBe("uploads/image/2026/10/a b.png");
  });

  it("extracts avatar keys and raw keys", () => {
    expect(
      mediaKeyFromUrl("https://s3ielts.lowng.dev/ielts-media/avatars/u1/pic.png?X-Amz-Signature=abc")
    ).toBe("avatars/u1/pic.png");
    expect(mediaKeyFromUrl("https://cdn.example.com/avatars/u1/pic.png")).toBe("avatars/u1/pic.png");
    expect(mediaKeyFromUrl("uploads/image/2026/10/banner.png")).toBe("uploads/image/2026/10/banner.png");
    expect(mediaKeyFromUrl("avatars/u1/pic.png")).toBe("avatars/u1/pic.png");
  });

  it("returns null for non-media / external URLs without warning and warns on malformed http URLs", () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    expect(mediaKeyFromUrl("https://images.unsplash.com/photo-1?w=600")).toBeNull();
    expect(mediaKeyFromUrl("plain-non-url-string")).toBeNull();
    expect(mediaKeyFromUrl("")).toBeNull();
    expect(mediaKeyFromUrl(null)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();

    expect(mediaKeyFromUrl("https://[invalid-url")).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      "media.url_parse_failed",
      expect.objectContaining({ message: expect.any(String) })
    );
  });
});

describe("normalizeBannerUrl & toStoredBannerUrl", () => {
  it("strips presigned query parameters from MinIO URLs and keeps external URLs", () => {
    const key = "uploads/image/2026/10/banner.png";
    const presigned = `${env.PUBLIC_MEDIA_URL}/${key}?X-Amz-Signature=deadbeef`;
    const expected = `${env.PUBLIC_MEDIA_URL.replace(/\/+$/, "")}/${key}`;

    expect(normalizeBannerUrl(presigned)).toBe(expected);
    expect(toStoredBannerUrl(presigned)).toBe(expected);
    expect(normalizeBannerUrl("https://images.unsplash.com/photo-1?w=600")).toBe(
      "https://images.unsplash.com/photo-1?w=600"
    );
    expect(toStoredBannerUrl("")).toBeUndefined();
    expect(toStoredBannerUrl(null)).toBeUndefined();
  });
});

describe("presignGetObject cache (BE-MED-06)", () => {
  it("reuses cached presigned URL within TTL and re-signs after expiration", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));

    const spy = vi
      .spyOn(minioPresignClient, "presignedGetObject")
      .mockResolvedValueOnce("https://minio/signed-1")
      .mockResolvedValueOnce("https://minio/signed-2");

    const first = await presignGetObject("uploads/audio/a.mp3", 900);
    const second = await presignGetObject("uploads/audio/a.mp3", 900);
    expect(first).toBe("https://minio/signed-1");
    expect(second).toBe("https://minio/signed-1");
    expect(spy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(PRESIGN_CACHE_TTL_MS + 1);
    const third = await presignGetObject("uploads/audio/a.mp3", 900);
    expect(third).toBe("https://minio/signed-2");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("evicts oldest LRU entry when capacity reaches PRESIGN_CACHE_MAX_SIZE", async () => {
    const spy = vi
      .spyOn(minioPresignClient, "presignedGetObject")
      .mockImplementation(async (_bucket, key) => `https://minio/${key}`);

    for (let i = 0; i < PRESIGN_CACHE_MAX_SIZE; i += 1) {
      await presignGetObject(`uploads/audio/${i}.mp3`, 900);
    }
    expect(getPresignCacheSize()).toBe(PRESIGN_CACHE_MAX_SIZE);

    // Promote item 0 to MRU
    await presignGetObject("uploads/audio/0.mp3", 900);
    expect(spy).toHaveBeenCalledTimes(PRESIGN_CACHE_MAX_SIZE);

    // Insert one more -> item 1 (oldest) should be evicted, item 0 stays cached
    await presignGetObject("uploads/audio/new.mp3", 900);
    expect(getPresignCacheSize()).toBe(PRESIGN_CACHE_MAX_SIZE);

    await presignGetObject("uploads/audio/0.mp3", 900);
    expect(spy).toHaveBeenCalledTimes(PRESIGN_CACHE_MAX_SIZE + 1);

    await presignGetObject("uploads/audio/1.mp3", 900);
    expect(spy).toHaveBeenCalledTimes(PRESIGN_CACHE_MAX_SIZE + 2);
  });

  it("logs a warning and returns null when presignedGetObject fails", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.spyOn(minioPresignClient, "presignedGetObject").mockRejectedValueOnce(
      new Error("MinIO offline")
    );

    const result = await presignGetObject("uploads/audio/fail.mp3", 900);
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      "media.presign_get_failed",
      expect.objectContaining({
        key: "uploads/audio/fail.mp3",
        message: "MinIO offline",
      })
    );
  });
});
