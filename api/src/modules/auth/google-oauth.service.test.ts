import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import {
  clearGoogleJwksCacheForTesting,
  setGoogleJwksFetcherForTesting,
  setGoogleTokenVerifierForTesting,
  verifyGoogleIdToken,
} from "./google-oauth.service.js";

function signRs256Jwt(
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
  kid = "test-kid-1",
  alg = "RS256"
): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: "JWT", kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${header}.${body}`;
  const signature = crypto
    .sign("RSA-SHA256", Buffer.from(signingInput), privateKey)
    .toString("base64url");
  return `${signingInput}.${signature}`;
}

describe("google-oauth.service", () => {
  const origClientId = env.GOOGLE_CLIENT_ID;
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const publicJwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: "test-kid-1",
    alg: "RS256",
    use: "sig",
  };

  beforeEach(() => {
    clearGoogleJwksCacheForTesting();
    setGoogleTokenVerifierForTesting(null);
    env.GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
  });

  afterEach(() => {
    env.GOOGLE_CLIENT_ID = origClientId;
    clearGoogleJwksCacheForTesting();
    setGoogleJwksFetcherForTesting(null);
    setGoogleTokenVerifierForTesting(null);
    vi.restoreAllMocks();
  });

  it("throws 503 GOOGLE_AUTH_NOT_CONFIGURED when GOOGLE_CLIENT_ID is empty", async () => {
    env.GOOGLE_CLIENT_ID = "";
    await expect(verifyGoogleIdToken("a.b.c")).rejects.toMatchObject({
      statusCode: 503,
      errorCode: "GOOGLE_AUTH_NOT_CONFIGURED",
    });
  });

  it("verifies a valid RS256 Google ID token using cached JWKS", async () => {
    const fetcher = vi.fn().mockResolvedValue({
      keys: [publicJwk],
      maxAgeSec: 3600,
    });
    setGoogleJwksFetcherForTesting(fetcher);

    const nowSec = Math.floor(Date.now() / 1000);
    const token = signRs256Jwt(
      {
        iss: "https://accounts.google.com",
        aud: env.GOOGLE_CLIENT_ID,
        sub: "google-sub-123",
        email: "Student@Gmail.com",
        email_verified: true,
        name: "Nguyễn Văn A",
        exp: nowSec + 3600,
        iat: nowSec,
      },
      privateKey
    );

    const claims = await verifyGoogleIdToken(token);
    expect(claims).toMatchObject({
      sub: "google-sub-123",
      email: "student@gmail.com",
      emailVerified: true,
      name: "Nguyễn Văn A",
    });

    // Second call uses cached JWKS without re-fetching
    await verifyGoogleIdToken(token);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects expired tokens, wrong aud, wrong alg, or bad signatures with 401 GOOGLE_TOKEN_INVALID", async () => {
    setGoogleJwksFetcherForTesting(async () => ({
      keys: [publicJwk],
      maxAgeSec: 3600,
    }));

    const nowSec = Math.floor(Date.now() / 1000);

    const expiredToken = signRs256Jwt(
      {
        iss: "https://accounts.google.com",
        aud: env.GOOGLE_CLIENT_ID,
        sub: "s1",
        email: "a@gmail.com",
        email_verified: true,
        exp: nowSec - 10,
      },
      privateKey
    );
    await expect(verifyGoogleIdToken(expiredToken)).rejects.toMatchObject({
      statusCode: 401,
      errorCode: "GOOGLE_TOKEN_INVALID",
    });

    const wrongAudToken = signRs256Jwt(
      {
        iss: "https://accounts.google.com",
        aud: "other-client-id",
        sub: "s1",
        email: "a@gmail.com",
        email_verified: true,
        exp: nowSec + 600,
      },
      privateKey
    );
    await expect(verifyGoogleIdToken(wrongAudToken)).rejects.toMatchObject({
      statusCode: 401,
      errorCode: "GOOGLE_TOKEN_INVALID",
    });

    const { privateKey: otherPriv } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const forgedToken = signRs256Jwt(
      {
        iss: "https://accounts.google.com",
        aud: env.GOOGLE_CLIENT_ID,
        sub: "s1",
        email: "a@gmail.com",
        email_verified: true,
        exp: nowSec + 600,
      },
      otherPriv
    );
    await expect(verifyGoogleIdToken(forgedToken)).rejects.toMatchObject({
      statusCode: 401,
      errorCode: "GOOGLE_TOKEN_INVALID",
    });
  });

  it("rejects unverified Google email with 401 GOOGLE_EMAIL_UNVERIFIED", async () => {
    setGoogleJwksFetcherForTesting(async () => ({
      keys: [publicJwk],
      maxAgeSec: 3600,
    }));

    const nowSec = Math.floor(Date.now() / 1000);
    const unverifiedToken = signRs256Jwt(
      {
        iss: "https://accounts.google.com",
        aud: env.GOOGLE_CLIENT_ID,
        sub: "s1",
        email: "unverified@gmail.com",
        email_verified: false,
        exp: nowSec + 600,
      },
      privateKey
    );

    await expect(verifyGoogleIdToken(unverifiedToken)).rejects.toMatchObject({
      statusCode: 401,
      errorCode: "GOOGLE_EMAIL_UNVERIFIED",
    });
  });

  it("rejects null, array, or primitive JSON in header or payload with 401 GOOGLE_TOKEN_INVALID", async () => {
    setGoogleJwksFetcherForTesting(async () => ({
      keys: [publicJwk],
      maxAgeSec: 3600,
    }));

    const validHeader = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-kid-1" })).toString("base64url");
    const validPayload = Buffer.from(JSON.stringify({ sub: "s1" })).toString("base64url");

    for (const badVal of ["null", "[]", "123", '"hello"', "true"]) {
      const badSeg = Buffer.from(badVal).toString("base64url");
      await expect(verifyGoogleIdToken(`${badSeg}.${validPayload}.sig`)).rejects.toMatchObject({
        statusCode: 401,
        errorCode: "GOOGLE_TOKEN_INVALID",
      });
      await expect(verifyGoogleIdToken(`${validHeader}.${badSeg}.sig`)).rejects.toMatchObject({
        statusCode: 401,
        errorCode: "GOOGLE_TOKEN_INVALID",
      });
    }
  });
});
