import { env } from "../../config/env.js";
import { mediaKeyFromUrl, normalizeBannerUrl } from "../../config/minio.js";
import { resolveMediaKeyUrl } from "../../modules/media/media.service.js";

/**
 * Resolves a stored banner URL or MinIO object key to a browser-usable URL.
 * Returns `undefined` when empty/falsy, presigns internal SeaweedFS keys when
 * `MINIO_BUCKET_POLICY === "private"`, and normalizes public/external URLs.
 */
export async function resolveBannerUrl(
  url: string | null | undefined
): Promise<string | undefined> {
  if (!url) return undefined;
  if (env.MINIO_BUCKET_POLICY === "private") {
    const key = mediaKeyFromUrl(url);
    if (key) {
      return await resolveMediaKeyUrl(key);
    }
  }
  return normalizeBannerUrl(url) ?? undefined;
}
