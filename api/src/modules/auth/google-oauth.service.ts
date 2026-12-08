import crypto from "node:crypto";
import {
  ServiceUnavailableError,
  UnauthorizedError,
} from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ALLOWED_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const DEFAULT_JWKS_TTL_SEC = 3600;
const MIN_JWKS_TTL_SEC = 60;

export interface GoogleIdTokenClaims {
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
}

export type GoogleTokenVerifierFn = (idToken: string) => Promise<GoogleIdTokenClaims>;

export type GoogleJwksFetchResult = {
  keys: Array<Record<string, unknown>>;
  maxAgeSec?: number;
};

export type GoogleJwksFetcherFn = () => Promise<GoogleJwksFetchResult>;

let testingVerifier: GoogleTokenVerifierFn | null = null;
let testingJwksFetcher: GoogleJwksFetcherFn | null = null;
let cachedJwks: {
  keys: Map<string, crypto.KeyObject>;
  expiresAtMs: number;
} | null = null;

export function setGoogleTokenVerifierForTesting(fn: GoogleTokenVerifierFn | null): void {
  testingVerifier = fn;
}

export function setGoogleJwksFetcherForTesting(fn: GoogleJwksFetcherFn | null): void {
  testingJwksFetcher = fn;
}

export function clearGoogleJwksCacheForTesting(): void {
  cachedJwks = null;
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return DEFAULT_JWKS_TTL_SEC;
  const match = /max-age=(\d+)/i.exec(cacheControl);
  if (!match) return DEFAULT_JWKS_TTL_SEC;
  const parsed = Number(match[1]);
  if (!Number.isFinite(parsed)) return DEFAULT_JWKS_TTL_SEC;
  return Math.max(MIN_JWKS_TTL_SEC, parsed);
}

async function fetchGoogleJwksFromRemote(): Promise<GoogleJwksFetchResult> {
  if (testingJwksFetcher) {
    return testingJwksFetcher();
  }

  const response = await fetch(GOOGLE_JWKS_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new ServiceUnavailableError(
      "GOOGLE_AUTH_NOT_CONFIGURED",
      "Không thể tải khóa xác thực từ Google."
    );
  }
  const json = (await response.json()) as { keys?: Array<Record<string, unknown>> };
  const maxAgeSec = parseMaxAgeSeconds(response.headers.get("cache-control"));
  return {
    keys: Array.isArray(json.keys) ? json.keys : [],
    maxAgeSec,
  };
}

async function getGooglePublicKey(kid: string, forceRefresh = false): Promise<crypto.KeyObject | null> {
  const nowMs = Date.now();
  if (!forceRefresh && cachedJwks && cachedJwks.expiresAtMs > nowMs) {
    const hit = cachedJwks.keys.get(kid);
    if (hit) return hit;
  }

  const fetched = await fetchGoogleJwksFromRemote();
  const keyMap = new Map<string, crypto.KeyObject>();
  for (const jwk of fetched.keys) {
    const jwkKid = typeof jwk.kid === "string" ? jwk.kid : "";
    if (!jwkKid) continue;
    try {
      const keyObj = crypto.createPublicKey({
        key: jwk as unknown as crypto.webcrypto.JsonWebKey,
        format: "jwk",
      });
      keyMap.set(jwkKid, keyObj);
    } catch {
      // Ignore malformed individual key entries
      continue;
    }
  }
  const ttlSec = Math.max(MIN_JWKS_TTL_SEC, fetched.maxAgeSec ?? DEFAULT_JWKS_TTL_SEC);
  cachedJwks = {
    keys: keyMap,
    expiresAtMs: nowMs + ttlSec * 1000,
  };

  return keyMap.get(kid) ?? null;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const decoded = Buffer.from(segment, "base64url").toString("utf8");
  const parsed: unknown = JSON.parse(decoded);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Google ID token không hợp lệ.");
  }
  return parsed as T;
}

export async function verifyGoogleIdToken(idToken: string): Promise<GoogleIdTokenClaims> {
  const expectedClientId = env.GOOGLE_CLIENT_ID.trim();
  if (!expectedClientId) {
    throw new ServiceUnavailableError(
      "GOOGLE_AUTH_NOT_CONFIGURED",
      "Đăng nhập Google chưa được cấu hình."
    );
  }

  if (testingVerifier) {
    return testingVerifier(idToken);
  }

  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Google ID token không hợp lệ.");
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  let header: { alg?: unknown; kid?: unknown };
  let payload: {
    iss?: unknown;
    aud?: unknown;
    exp?: unknown;
    sub?: unknown;
    email?: unknown;
    email_verified?: unknown;
    name?: unknown;
    picture?: unknown;
  };

  try {
    header = decodeBase64UrlJson(headerB64);
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    throw new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Google ID token không hợp lệ.");
  }

  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid.trim()) {
    throw new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Google ID token không hợp lệ.");
  }

  let publicKey = await getGooglePublicKey(header.kid, false);
  if (!publicKey) {
    publicKey = await getGooglePublicKey(header.kid, true);
  }
  if (!publicKey) {
    throw new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Không tìm thấy khóa xác thực Google phù hợp.");
  }

  let signatureValid: boolean;
  try {
    signatureValid = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
      publicKey,
      Buffer.from(signatureB64, "base64url")
    );
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    throw new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Chữ ký Google ID token không hợp lệ.");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    typeof payload.iss !== "string" ||
    !ALLOWED_ISSUERS.has(payload.iss) ||
    payload.aud !== expectedClientId ||
    typeof payload.exp !== "number" ||
    payload.exp <= nowSec ||
    typeof payload.sub !== "string" ||
    !payload.sub.trim() ||
    typeof payload.email !== "string" ||
    !payload.email.includes("@")
  ) {
    throw new UnauthorizedError("GOOGLE_TOKEN_INVALID", "Google ID token không hợp lệ hoặc đã hết hạn.");
  }

  if (payload.email_verified !== true) {
    throw new UnauthorizedError(
      "GOOGLE_EMAIL_UNVERIFIED",
      "Tài khoản Google chưa xác minh địa chỉ email."
    );
  }

  return {
    sub: payload.sub.trim(),
    email: payload.email.toLowerCase().trim(),
    emailVerified: true,
    ...(typeof payload.name === "string" && payload.name.trim()
      ? { name: payload.name.trim() }
      : {}),
    ...(typeof payload.picture === "string" && payload.picture.trim()
      ? { picture: payload.picture.trim() }
      : {}),
  };
}
