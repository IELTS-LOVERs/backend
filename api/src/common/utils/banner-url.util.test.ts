import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import { clearPresignCache, minioPresignClient } from "../../config/minio.js";
import { resolveBannerUrl } from "./banner-url.util.js";

describe("resolveBannerUrl", () => {
  const originalPolicy = env.MINIO_BUCKET_POLICY;

  beforeEach(() => {
    vi.restoreAllMocks();
    clearPresignCache();
  });

  afterEach(() => {
    env.MINIO_BUCKET_POLICY = originalPolicy;
  });

  it("returns undefined for null, undefined, empty, or whitespace-only inputs", async () => {
    expect(await resolveBannerUrl(null)).toBeUndefined();
    expect(await resolveBannerUrl(undefined)).toBeUndefined();
    expect(await resolveBannerUrl("")).toBeUndefined();
    expect(await resolveBannerUrl("   ")).toBeUndefined();
  });

  it("presigns static MinIO URLs, expired presigned URLs, and raw keys when bucket policy is private", async () => {
    env.MINIO_BUCKET_POLICY = "private";
    const presignSpy = vi
      .spyOn(minioPresignClient, "presignedGetObject")
      .mockResolvedValue("https://signed.example.com/ielts-media/uploads/banner.jpg?X-Amz-Signature=sig");

    const fromStatic = await resolveBannerUrl(`${env.PUBLIC_MEDIA_URL}/uploads/banner.jpg`);
    const fromExpired = await resolveBannerUrl(
      `${env.PUBLIC_MEDIA_URL}/uploads/banner-2.jpg?X-Amz-Signature=old`
    );
    const fromRawKey = await resolveBannerUrl("uploads/banner-3.jpg");

    expect(fromStatic).toBe(
      "https://signed.example.com/ielts-media/uploads/banner.jpg?X-Amz-Signature=sig"
    );
    expect(fromExpired).toBe(
      "https://signed.example.com/ielts-media/uploads/banner.jpg?X-Amz-Signature=sig"
    );
    expect(fromRawKey).toBe(
      "https://signed.example.com/ielts-media/uploads/banner.jpg?X-Amz-Signature=sig"
    );
    expect(presignSpy).toHaveBeenCalledTimes(3);
  });

  it("falls back to the permanent public URL when presigning fails under private policy", async () => {
    env.MINIO_BUCKET_POLICY = "private";
    vi.spyOn(minioPresignClient, "presignedGetObject").mockRejectedValueOnce(
      new Error("MinIO unavailable")
    );

    const result = await resolveBannerUrl("uploads/fallback-banner.png");

    expect(result).toBe(`${env.PUBLIC_MEDIA_URL}/uploads/fallback-banner.png`);
  });

  it("normalizes signed MinIO URLs to permanent public URLs under public-read policy", async () => {
    env.MINIO_BUCKET_POLICY = "public-read";
    const presignSpy = vi.spyOn(minioPresignClient, "presignedGetObject");

    const result = await resolveBannerUrl(
      `${env.PUBLIC_MEDIA_URL}/uploads/public-banner.jpg?X-Amz-Algorithm=AWS4&X-Amz-Signature=old`
    );

    expect(result).toBe(`${env.PUBLIC_MEDIA_URL}/uploads/public-banner.jpg`);
    expect(presignSpy).not.toHaveBeenCalled();
  });

  it("passes external URLs through unchanged under both private and public-read policies", async () => {
    const externalUrl = "https://images.unsplash.com/photo-1503676260728-1c00da094a0b";
    const presignSpy = vi.spyOn(minioPresignClient, "presignedGetObject");

    env.MINIO_BUCKET_POLICY = "private";
    expect(await resolveBannerUrl(externalUrl)).toBe(externalUrl);

    env.MINIO_BUCKET_POLICY = "public-read";
    expect(await resolveBannerUrl(externalUrl)).toBe(externalUrl);
    expect(presignSpy).not.toHaveBeenCalled();
  });
});
