import { describe, expect, it } from "vitest";
import {
  EnvSchema,
  FORBIDDEN_PRODUCTION_SECRETS,
  MIN_PRODUCTION_SECRET_LENGTH,
  validateProductionSecrets,
} from "./env.js";

const STRONG_A = "a".repeat(MIN_PRODUCTION_SECRET_LENGTH);
const STRONG_B = "b".repeat(MIN_PRODUCTION_SECRET_LENGTH);

describe("validateProductionSecrets", () => {
  it("does nothing outside production", () => {
    expect(
      validateProductionSecrets({
        NODE_ENV: "development",
        JWT_ACCESS_SECRET: "change-me-access-secret",
        JWT_REFRESH_SECRET: "change-me-refresh-secret",
      })
    ).toEqual([]);

    expect(
      validateProductionSecrets({
        NODE_ENV: "test",
        JWT_ACCESS_SECRET: "secret",
        JWT_REFRESH_SECRET: "secret",
      })
    ).toEqual([]);
  });

  it("rejects the shipped default secrets in production", () => {
    const issues = validateProductionSecrets({
      NODE_ENV: "production",
      JWT_ACCESS_SECRET: "change-me-access-secret",
      JWT_REFRESH_SECRET: "change-me-refresh-secret",
    });

    expect(issues.length).toBeGreaterThanOrEqual(2);
    expect(issues.join(" ")).toContain("JWT_ACCESS_SECRET");
    expect(issues.join(" ")).toContain("JWT_REFRESH_SECRET");
  });

  it("rejects short secrets even when not on the denylist", () => {
    const issues = validateProductionSecrets({
      NODE_ENV: "production",
      JWT_ACCESS_SECRET: "short-secret",
      JWT_REFRESH_SECRET: STRONG_B,
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("JWT_ACCESS_SECRET");
  });

  it("rejects identical access and refresh secrets", () => {
    const issues = validateProductionSecrets({
      NODE_ENV: "production",
      JWT_ACCESS_SECRET: STRONG_A,
      JWT_REFRESH_SECRET: STRONG_A,
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("khác nhau");
  });

  it("accepts two strong distinct secrets", () => {
    expect(
      validateProductionSecrets({
        NODE_ENV: "production",
        JWT_ACCESS_SECRET: STRONG_A,
        JWT_REFRESH_SECRET: STRONG_B,
      })
    ).toEqual([]);
  });

  it("ships the expected denylist entries", () => {
    expect(FORBIDDEN_PRODUCTION_SECRETS.has("change-me-access-secret")).toBe(true);
    expect(FORBIDDEN_PRODUCTION_SECRETS.has("change-me-refresh-secret")).toBe(true);
    expect(FORBIDDEN_PRODUCTION_SECRETS.has("secret")).toBe(true);
    expect(FORBIDDEN_PRODUCTION_SECRETS.has("changeme")).toBe(true);
  });
});

describe("EnvSchema defaults", () => {
  const baseEnv = {
    NODE_ENV: "test",
    MONGODB_URI: "mongodb://localhost:27017/ielts",
    JWT_ACCESS_SECRET: "test-access-secret",
    JWT_REFRESH_SECRET: "test-refresh-secret",
    MINIO_ENDPOINT: "localhost",
    MINIO_ACCESS_KEY: "minioadmin",
    MINIO_SECRET_KEY: "minioadmin",
    PUBLIC_MEDIA_URL: "http://localhost:9000/ielts-media",
  };

  it("defaults MINIO_BUCKET_POLICY to private", () => {
    const parsed = EnvSchema.parse(baseEnv);
    expect(parsed.MINIO_BUCKET_POLICY).toBe("private");
  });

  it("accepts explicit public-read MINIO_BUCKET_POLICY", () => {
    const parsed = EnvSchema.parse({
      ...baseEnv,
      MINIO_BUCKET_POLICY: "public-read",
    });
    expect(parsed.MINIO_BUCKET_POLICY).toBe("public-read");
  });

  it("provides expected AI gateway and placement defaults", () => {
    const parsed = EnvSchema.parse(baseEnv);
    expect(parsed.OPENROUTER_API_KEY).toBeUndefined();
    expect(parsed.OPENROUTER_BASE_URL).toBe("https://openrouter.ai/api/v1");
    expect(parsed.OPENROUTER_APP_URL).toBe("https://ieltslovers.vn");
    expect(parsed.OPENROUTER_APP_TITLE).toBe("IELTSLOVERs");
    expect(parsed.AI_FEATURES_ENABLED).toBe(false);
    expect(parsed.AI_MODEL_TEXT).toBe("deepseek/deepseek-chat");
    expect(parsed.AI_MODEL_VISION).toBe("google/gemini-3.5-flash");
    expect(parsed.AI_MODEL_AUDIO).toBe("google/gemini-3.5-flash-lite");
    expect(parsed.AI_MODEL_STT).toBe("google/gemini-3.5-flash-lite");
    expect(parsed.AI_REQUEST_TIMEOUT_MS).toBe(45000);
    expect(parsed.AI_MAX_RETRIES).toBe(2);
    expect(parsed.AI_WORKER_ENABLED).toBe(false);
    expect(parsed.AI_WORKER_CONCURRENCY).toBe(2);
    expect(parsed.AI_JOB_MAX_ATTEMPTS).toBe(3);
    expect(parsed.PLACEMENT_RETAKE_DAYS).toBe(30);
  });

  it("provides expected Phase 10 SePay billing & Phase 11 Google OAuth defaults", () => {
    const parsed = EnvSchema.parse(baseEnv);
    expect(parsed.SEPAY_BANK_CODE).toBe("");
    expect(parsed.SEPAY_ACCOUNT_NUMBER).toBe("");
    expect(parsed.SEPAY_ACCOUNT_NAME).toBe("");
    expect(parsed.SEPAY_BANK_MEMO_PREFIX).toBe("");
    expect(parsed.SEPAY_WEBHOOK_AUTH_MODE).toBe("hmac");
    expect(parsed.SEPAY_WEBHOOK_SECRET).toBe("");
    expect(parsed.SEPAY_API_KEY).toBe("");
    expect(parsed.SEPAY_API_TOKEN).toBe("");
    expect(parsed.SEPAY_API_BASE_URL).toBe("https://userapi.sepay.vn/v2");
    expect(parsed.SEPAY_ORDER_CODE_PREFIX).toBe("IL");
    expect(parsed.SEPAY_WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    expect(parsed.BILLING_ORDER_TTL_MINUTES).toBe(15);
    expect(parsed.APP_BASE_URL).toBe("http://localhost:3000");
    expect(parsed.GOOGLE_CLIENT_ID).toBe("");
  });

  it("fails fast in production when AI_FEATURES_ENABLED=true and OPENROUTER_API_KEY is missing", () => {
    const prodBase = {
      ...baseEnv,
      NODE_ENV: "production",
      JWT_ACCESS_SECRET: STRONG_A,
      JWT_REFRESH_SECRET: STRONG_B,
      REQUIRE_ASSIGNMENT_FOR_ATTEMPT: "true",
      AI_FEATURES_ENABLED: "true",
    };

    const failed = EnvSchema.safeParse(prodBase);
    expect(failed.success).toBe(false);
    if (!failed.success) {
      expect(failed.error.issues.some((i) => i.message.includes("OPENROUTER_API_KEY"))).toBe(true);
    }

    const withKey = EnvSchema.safeParse({
      ...prodBase,
      OPENROUTER_API_KEY: "sk-or-v1-test-key",
    });
    expect(withKey.success).toBe(true);
  });

  it("allows production boot without OPENROUTER_API_KEY when AI_FEATURES_ENABLED=false", () => {
    const parsed = EnvSchema.safeParse({
      ...baseEnv,
      NODE_ENV: "production",
      JWT_ACCESS_SECRET: STRONG_A,
      JWT_REFRESH_SECRET: STRONG_B,
      REQUIRE_ASSIGNMENT_FOR_ATTEMPT: "true",
      AI_FEATURES_ENABLED: "false",
    });
    expect(parsed.success).toBe(true);
  });
});
