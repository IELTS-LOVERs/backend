import { Client } from "minio";
import { env } from "./env.js";
import { logger } from "../common/utils/logger.js";

export const minioClient = new Client({
  endPoint: env.MINIO_ENDPOINT,
  port: env.MINIO_PORT,
  useSSL: env.MINIO_USE_SSL,
  accessKey: env.MINIO_ACCESS_KEY,
  secretKey: env.MINIO_SECRET_KEY,
});

export interface PresignConnection {
  endPoint: string;
  port: number;
  useSSL: boolean;
}

/**
 * I-2: resolve the connection that presigned URLs must be signed with. The
 * signature covers the Host header, so URLs are only usable from a browser if
 * they embed a client-reachable host (e.g. `media.example.com`), while the API
 * keeps talking to the internal endpoint (e.g. docker hostname `minio`).
 * Pure helper so the resolution logic is unit-testable.
 */
export function resolvePresignConnection(config: {
  endpoint: string;
  port: number;
  useSSL: boolean;
  publicEndpoint?: string;
  publicPort?: number;
  publicUseSSL?: boolean;
}): PresignConnection {
  return {
    endPoint: config.publicEndpoint ?? config.endpoint,
    port: config.publicPort ?? config.port,
    useSSL: config.publicUseSSL ?? config.useSSL,
  };
}

export const presignConnection: PresignConnection = resolvePresignConnection({
  endpoint: env.MINIO_ENDPOINT,
  port: env.MINIO_PORT,
  useSSL: env.MINIO_USE_SSL,
  publicEndpoint: env.MINIO_PUBLIC_ENDPOINT,
  publicPort: env.MINIO_PUBLIC_PORT,
  publicUseSSL: env.MINIO_PUBLIC_USE_SSL,
});

/**
 * Mobile devices can only load media if the public host is reachable from the
 * internet and served over HTTPS (mixed content is blocked). Surface obvious
 * misconfiguration at boot instead of leaving it to "images sometimes fail".
 */
function warnAboutPublicMediaConfig(): void {
  if (env.NODE_ENV !== "production") return;

  const localHosts = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);
  if (
    env.MINIO_PUBLIC_ENDPOINT &&
    localHosts.has(env.MINIO_PUBLIC_ENDPOINT.toLowerCase())
  ) {
    logger.warn("media.public_endpoint_local", {
      minioPublicEndpoint: env.MINIO_PUBLIC_ENDPOINT,
    });
  }

  if (env.PUBLIC_MEDIA_URL.startsWith("http://")) {
    logger.warn("media.public_media_url_insecure", {
      publicMediaUrl: env.PUBLIC_MEDIA_URL,
    });
  }

  try {
    const host = new URL(env.PUBLIC_MEDIA_URL).hostname.toLowerCase();
    if (localHosts.has(host)) {
      logger.warn("media.public_media_url_local", {
        publicMediaUrl: env.PUBLIC_MEDIA_URL,
      });
    }
  } catch (error) {
    logger.warn("media.public_media_url_invalid", {
      publicMediaUrl: env.PUBLIC_MEDIA_URL,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

warnAboutPublicMediaConfig();

const presignUsesInternalEndpoint =
  presignConnection.endPoint === env.MINIO_ENDPOINT &&
  presignConnection.port === env.MINIO_PORT &&
  presignConnection.useSSL === env.MINIO_USE_SSL;

/**
 * Client used ONLY for presigning (upload PUT / media GET). Falls back to the
 * regular client when no distinct public endpoint is configured.
 */
export const minioPresignClient = presignUsesInternalEndpoint
  ? minioClient
  : new Client({
      endPoint: presignConnection.endPoint,
      port: presignConnection.port,
      useSSL: presignConnection.useSSL,
      accessKey: env.MINIO_ACCESS_KEY,
      secretKey: env.MINIO_SECRET_KEY,
    });

export async function ensureBucket(bucketName: string): Promise<void> {
  const exists = await minioClient.bucketExists(bucketName).catch((error: unknown) => {
    logger.warn("media.bucket_exists_check_failed", {
      bucket: bucketName,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  });

  if (!exists) {
    await minioClient.makeBucket(bucketName);
    logger.info("media.bucket_created", { bucket: bucketName });
  } else {
    logger.info("media.bucket_ready", { bucket: bucketName });
  }

  await ensureBucketPolicy(bucketName);
}

export function buildPublicReadPolicy(bucketName: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "PublicReadGetObject",
        Effect: "Allow",
        Principal: { AWS: ["*"] },
        Action: ["s3:GetObject"],
        Resource: [`arn:aws:s3:::${bucketName}/*`],
      },
    ],
  });
}

/**
 * Make the bucket anonymously readable so media URLs stored in MongoDB
 * (`PUBLIC_MEDIA_URL/<key>`) keep working forever — a presigned URL expires
 * after a few minutes and used to be persisted, which is why banners broke.
 * Idempotent: runs on every boot so pre-existing private buckets get fixed.
 */
export async function ensureBucketPolicy(bucketName: string): Promise<void> {
  if (env.MINIO_BUCKET_POLICY !== "public-read") {
    logger.info("media.bucket_policy_skipped", { bucket: bucketName });
    return;
  }

  try {
    await minioClient.setBucketPolicy(bucketName, buildPublicReadPolicy(bucketName));
    logger.info("media.bucket_policy_applied", { bucket: bucketName });
  } catch (error) {
    // Never block boot: uploads still work, only public GETs may 403.
    logger.warn("media.bucket_policy_failed", {
      bucket: bucketName,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Permanent public URL for an object key. This is what gets stored in the DB
 * (exam banner, avatar…), so it must never carry a signature or an expiry.
 * Undefined keys serialize to `undefined` so optional fields stay absent.
 */
export function publicObjectUrl(key: string | null | undefined): string | undefined {
  if (!key) return undefined;
  return `${env.PUBLIC_MEDIA_URL.replace(/\/+$/, "")}/${key.replace(/^\/+/, "")}`;
}

/**
 * Turn a stored media URL (or raw object key) back into its object key.
 * Understands every shape we have ever handed to the client:
 *   - `https://host/ielts-media/uploads/...` or `.../avatars/...` (static public URL)
 *   - `...?X-Amz-...` / `...?X-Amz-Signature=...` (presigned, may be expired)
 *   - `http://localhost:9010/ielts-media/uploads/...` (dev host)
 *   - Raw keys starting with `uploads/` or `avatars/`
 * Other URLs (Unsplash, external CDNs…) return null and must be left untouched.
 */
export function mediaKeyFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("uploads/") || trimmed.startsWith("avatars/")) {
    return trimmed;
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    logger.warn("media.url_parse_failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  const path = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
  const bucketPrefix = `${env.MINIO_BUCKET}/`;

  let key: string;
  if (path.startsWith(bucketPrefix)) {
    key = path.slice(bucketPrefix.length);
  } else if (path.startsWith("uploads/") || path.startsWith("avatars/")) {
    // Path-style URL whose host maps straight to the bucket (or virtual-host).
    key = path;
  } else {
    return null;
  }

  return key.length > 0 ? key : null;
}

/**
 * Normalise a stored banner URL to the permanent public object URL.
 * External URLs (Unsplash, …) pass through untouched.
 */
export function normalizeBannerUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  const key = mediaKeyFromUrl(trimmed);
  return key ? publicObjectUrl(key)! : trimmed;
}

/** Value to persist when a banner is set: never store a signed URL. */
export function toStoredBannerUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  return normalizeBannerUrl(url) ?? undefined;
}


/**
 * Short-lived bounded LRU in-memory cache of presigned GET URLs.
 *
 * Presigning is a cheap local HMAC computation (no network call), but exams can
 * reference the same media from many places; the cache avoids re-signing on
 * every request. Entries expire well before the URL itself so we never serve a
 * URL that is about to expire. Cache key includes the TTL so a short-TTL
 * library URL can never mask a long-TTL exam URL.
 */
export const PRESIGN_CACHE_TTL_MS = 60_000;
export const PRESIGN_CACHE_MAX_SIZE = 2000;
const presignCache = new Map<string, { url: string; expiresAt: number }>();

export function clearPresignCache(): void {
  presignCache.clear();
}

export function getPresignCacheSize(): number {
  return presignCache.size;
}

function setPresignCacheEntry(
  cacheKey: string,
  url: string,
  expiresInSeconds: number,
  now: number
): void {
  const ttlMs = Math.min(
    PRESIGN_CACHE_TTL_MS,
    Math.max(0, expiresInSeconds * 1000 - 5_000)
  );
  if (ttlMs <= 0) return;

  presignCache.delete(cacheKey);

  if (presignCache.size >= PRESIGN_CACHE_MAX_SIZE) {
    for (const [key, entry] of presignCache) {
      if (now >= entry.expiresAt) {
        presignCache.delete(key);
      }
    }
  }

  while (presignCache.size >= PRESIGN_CACHE_MAX_SIZE) {
    const oldestKey = presignCache.keys().next().value;
    if (oldestKey === undefined) break;
    presignCache.delete(oldestKey);
  }

  presignCache.set(cacheKey, { url, expiresAt: now + ttlMs });
}

/**
 * Build a presigned GET URL for an object (supports HTTP Range natively, so
 * `<audio>` seeking works). Returns null on failure so callers can decide on a
 * fallback instead of throwing away the whole response.
 */
export async function presignGetObject(
  key: string,
  expiresInSeconds: number
): Promise<string | null> {
  const now = Date.now();
  const cacheKey = `${env.MINIO_BUCKET}:${key}:${expiresInSeconds}`;
  const cached = presignCache.get(cacheKey);

  if (cached) {
    if (now < cached.expiresAt) {
      // Promote to MRU
      presignCache.delete(cacheKey);
      presignCache.set(cacheKey, cached);
      return cached.url;
    }
    presignCache.delete(cacheKey);
  }

  try {
    const url = await minioPresignClient.presignedGetObject(
      env.MINIO_BUCKET,
      key,
      expiresInSeconds
    );
    setPresignCacheEntry(cacheKey, url, expiresInSeconds, Date.now());
    return url;
  } catch (error) {
    logger.warn("media.presign_get_failed", {
      bucket: env.MINIO_BUCKET,
      key,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

