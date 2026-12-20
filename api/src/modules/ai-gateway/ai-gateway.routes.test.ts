import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { AiWritingFeedbackModel } from "../ai-feedback/ai-writing-feedback.model.js";
import { AiJobModel } from "./ai-job.model.js";
import { AiQuotaCounterModel } from "./ai-quota-counter.model.js";
import { AiSettingsModel, type IAiSettings } from "./ai-settings.model.js";
import { AiUsageLogModel } from "./ai-usage-log.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

function makeSettings(overrides?: Partial<IAiSettings>): IAiSettings {
  return {
    _id: "global",
    models: {
      text: "deepseek/deepseek-chat",
      vision: "google/gemini-3.5-flash",
      audio: "google/gemini-3.5-flash-lite",
      audioFallback: "google/gemini-2.5-flash-lite",
      stt: "google/gemini-3.5-flash-lite",
      sttFallback: "google/gemini-2.5-flash-lite",
    },
    quotas: {
      FREE: {
        writing_feedback: { daily: 2, monthly: 20 },
        speaking_feedback: { daily: 2, monthly: 20 },
        dictionary_ai: { daily: 0, monthly: 0 },
        exam_import: { daily: 0, monthly: 0 },
      },
      PRO: {
        writing_feedback: { daily: 10, monthly: 150 },
        speaking_feedback: { daily: 10, monthly: 150 },
        dictionary_ai: { daily: 100, monthly: 1500 },
        exam_import: { daily: 0, monthly: 0 },
      },
      staff: { unlimited: true },
    },
    guidelines: {},
    featureToggles: {
      writing_feedback: true,
      speaking_feedback: true,
      dictionary_ai: true,
      exam_import: true,
    },
    freeTierPolicy: {
      writingAccess: "limited_free",
      speakingAccess: "limited_free",
    },
    updatedAt: new Date("2026-12-06T00:00:00.000Z"),
    ...overrides,
  } as unknown as IAiSettings;
}

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  id: mongoose.Types.ObjectId = new mongoose.Types.ObjectId()
) {
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: "free",
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => {
    const query = {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(user) as Promise<IUser> & {
          lean: () => Promise<IUser>;
        };
        res.lean = vi.fn().mockResolvedValue(user);
        return res;
      }),
    };
    return query as never;
  }) as never);

  return { user, token: signAccessToken(user, sessionId) };
}

describe("ai-gateway routes", () => {
  const originalDatabase = mongoose.connection.db;
  const originalEnv = {
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
    AI_FEATURES_ENABLED: env.AI_FEATURES_ENABLED,
    AI_WORKER_ENABLED: env.AI_WORKER_ENABLED,
    ENABLE_PREMIUM_TIERS: env.ENABLE_PREMIUM_TIERS,
  };

  beforeEach(() => {
    invalidateAuthUserCache();
  });

  afterEach(() => {
    invalidateAuthUserCache();
    mongoose.connection.db = originalDatabase;
    (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY = originalEnv.OPENROUTER_API_KEY;
    (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED = originalEnv.AI_FEATURES_ENABLED;
    (env as { AI_WORKER_ENABLED: boolean }).AI_WORKER_ENABLED = originalEnv.AI_WORKER_ENABLED;
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS =
      originalEnv.ENABLE_PREMIUM_TIERS;
    vi.restoreAllMocks();
  });

  describe("GET /api/ai-jobs/:id", () => {
    it("allows owner and admin (200), forbids non-owner student/teacher (403), and returns 404 when missing", async () => {
      const ownerId = new mongoose.Types.ObjectId();
      const otherStudentId = new mongoose.Types.ObjectId();
      const teacherId = new mongoose.Types.ObjectId();
      const adminId = new mongoose.Types.ObjectId();
      const jobId = new mongoose.Types.ObjectId();

      const jobDoc = {
        _id: jobId,
        type: "writing_feedback",
        status: "queued",
        requestedBy: ownerId,
        targetRef: { kind: "attempt", id: new mongoose.Types.ObjectId() },
        idempotencyKey: "k1",
        attempts: 0,
        progress: 0,
        createdAt: new Date("2026-12-06T10:00:00.000Z"),
        updatedAt: new Date("2026-12-06T10:00:00.000Z"),
      };

      // Unauthenticated
      const unauth = await fetch(`${baseUrl}/api/ai-jobs/${jobId.toString()}`);
      expect(unauth.status).toBe(401);

      // Owner -> 200
      const { token: ownerToken } = mockAuthUser("student", ownerId);
      vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(jobDoc),
      } as never);
      const ownerRes = await fetch(`${baseUrl}/api/ai-jobs/${jobId.toString()}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(ownerRes.status).toBe(200);
      const ownerJson = (await ownerRes.json()) as { success: boolean; data: { id: string; status: string } };
      expect(ownerJson.success).toBe(true);
      expect(ownerJson.data.id).toBe(jobId.toString());
      expect(ownerJson.data.status).toBe("queued");

      // Admin -> 200
      const { token: adminToken } = mockAuthUser("admin", adminId);
      vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(jobDoc),
      } as never);
      const adminRes = await fetch(`${baseUrl}/api/ai-jobs/${jobId.toString()}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(adminRes.status).toBe(200);

      // Non-owner student -> 403
      const { token: otherToken } = mockAuthUser("student", otherStudentId);
      vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(jobDoc),
      } as never);
      const otherRes = await fetch(`${baseUrl}/api/ai-jobs/${jobId.toString()}`, {
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      expect(otherRes.status).toBe(403);

      // Non-owner teacher -> 403
      const { token: teacherToken } = mockAuthUser("teacher", teacherId);
      vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(jobDoc),
      } as never);
      const teacherRes = await fetch(`${baseUrl}/api/ai-jobs/${jobId.toString()}`, {
        headers: { Authorization: `Bearer ${teacherToken}` },
      });
      expect(teacherRes.status).toBe(403);

      // Missing job -> 404
      vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      const missingRes = await fetch(`${baseUrl}/api/ai-jobs/${new mongoose.Types.ObjectId().toString()}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(missingRes.status).toBe(404);
    });
  });

  describe("GET /api/ai/quota/me", () => {
    it("returns per-feature tier, daily, monthly, and resetAt for authenticated user", async () => {
      (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
      const studentId = new mongoose.Types.ObjectId();
      const { token } = mockAuthUser("student", studentId);

      vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
        lean: vi.fn().mockResolvedValue(makeSettings()),
      } as never);
      vi.spyOn(AiQuotaCounterModel, "find").mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      } as never);

      const res = await fetch(`${baseUrl}/api/ai/quota/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        data: {
          items: Record<
            string,
            { tier: string; daily: { used: number; limit: number }; monthly: { used: number; limit: number }; resetAt: string }
          >;
        };
      };

      expect(body.success).toBe(true);
      expect(body.data.items.writing_feedback).toMatchObject({
        tier: "FREE",
        daily: { used: 0, limit: 2 },
        monthly: { used: 0, limit: 20 },
      });
      expect(typeof body.data.items.writing_feedback.resetAt).toBe("string");
    });
  });

  describe("GET & PUT /api/admin/ai/settings", () => {
    it("blocks non-admin with 403, never returns OPENROUTER_API_KEY, increments guideline version on change, and validates <= 20000 chars", async () => {
      (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY = "sk-or-super-secret-value";

      const { token: studentToken } = mockAuthUser("student");
      const studentRes = await fetch(`${baseUrl}/api/admin/ai/settings`, {
        headers: { Authorization: `Bearer ${studentToken}` },
      });
      expect(studentRes.status).toBe(403);

      const { token: teacherToken } = mockAuthUser("teacher");
      const teacherRes = await fetch(`${baseUrl}/api/admin/ai/settings`, {
        headers: { Authorization: `Bearer ${teacherToken}` },
      });
      expect(teacherRes.status).toBe(403);

      const adminId = new mongoose.Types.ObjectId();
      const { token: adminToken } = mockAuthUser("admin", adminId);
      let currentSettings = makeSettings();

      vi.spyOn(AiSettingsModel, "findById").mockImplementation((() => ({
        lean: vi.fn().mockResolvedValue(currentSettings),
      })) as never);
      vi.spyOn(AiSettingsModel, "findOneAndUpdate").mockImplementation(((
        _filter: unknown,
        update: { $set?: Record<string, unknown> }
      ) => {
        currentSettings = {
          ...currentSettings,
          ...(update.$set ?? {}),
          updatedAt: new Date(),
        } as unknown as IAiSettings;
        return {
          lean: vi.fn().mockResolvedValue(currentSettings),
        } as never;
      }) as never);

      // GET settings -> 200 and no API key leaked
      const getRes = await fetch(`${baseUrl}/api/admin/ai/settings`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(getRes.status).toBe(200);
      const getText = await getRes.text();
      expect(getText).not.toContain("sk-or-super-secret-value");

      // PUT guideline text -> version becomes 1
      const put1 = await fetch(`${baseUrl}/api/admin/ai/settings`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          guidelines: { writing_feedback: { text: "Tiêu chí v1" } },
        }),
      });
      expect(put1.status).toBe(200);
      const put1Body = (await put1.json()) as {
        data: { guidelines: { writing_feedback: { text: string; version: number } } };
      };
      expect(put1Body.data.guidelines.writing_feedback.version).toBe(1);

      // PUT identical guideline text -> version stays 1
      const putSame = await fetch(`${baseUrl}/api/admin/ai/settings`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          guidelines: { writing_feedback: { text: "Tiêu chí v1" } },
        }),
      });
      expect(putSame.status).toBe(200);
      const putSameBody = (await putSame.json()) as {
        data: { guidelines: { writing_feedback: { version: number } } };
      };
      expect(putSameBody.data.guidelines.writing_feedback.version).toBe(1);

      // PUT changed guideline text -> version increments to 2
      const put2 = await fetch(`${baseUrl}/api/admin/ai/settings`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          guidelines: { writing_feedback: { text: "Tiêu chí v2" } },
        }),
      });
      expect(put2.status).toBe(200);
      const put2Body = (await put2.json()) as {
        data: { guidelines: { writing_feedback: { version: number } } };
      };
      expect(put2Body.data.guidelines.writing_feedback.version).toBe(2);

      // PUT > 20000 chars -> 400 VALIDATION_ERROR
      const putTooLong = await fetch(`${baseUrl}/api/admin/ai/settings`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          guidelines: { speaking_feedback: { text: "x".repeat(20_001) } },
        }),
      });
      expect(putTooLong.status).toBe(400);
      const errBody = (await putTooLong.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe("VALIDATION_ERROR");
    });
  });

  describe("GET /api/admin/ai/usage", () => {
    it("blocks non-admin (403) and aggregates day / feature / user reports for admin", async () => {
      const { token: teacherToken } = mockAuthUser("teacher");
      const denied = await fetch(
        `${baseUrl}/api/admin/ai/usage?from=2026-12-01&to=2026-12-06&groupBy=day`,
        { headers: { Authorization: `Bearer ${teacherToken}` } }
      );
      expect(denied.status).toBe(403);

      const { token: adminToken } = mockAuthUser("admin");
      const userId = new mongoose.Types.ObjectId();

      vi.spyOn(AiUsageLogModel, "aggregate")
        .mockResolvedValueOnce([
          {
            _id: "2026-12-06",
            requests: 2,
            inputTokens: 500,
            outputTokens: 100,
            costUsd: 0.0025,
            errorCount: 0,
          },
        ])
        .mockResolvedValueOnce([
          {
            _id: "writing_feedback",
            requests: 2,
            inputTokens: 500,
            outputTokens: 100,
            costUsd: 0.0025,
            errorCount: 0,
          },
        ])
        .mockResolvedValueOnce([
          {
            _id: userId.toString(),
            requests: 2,
            inputTokens: 500,
            outputTokens: 100,
            costUsd: 0.0025,
            errorCount: 0,
          },
        ]);

      vi.spyOn(UserModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { _id: userId, fullName: "Nguyễn Văn A", email: "a@example.com" },
          ]),
        }),
      } as never);

      for (const groupBy of ["day", "feature", "user"] as const) {
        const res = await fetch(
          `${baseUrl}/api/admin/ai/usage?from=2026-12-01&to=2026-12-06&groupBy=${groupBy}`,
          { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          data: { rows: Array<{ key: string; label?: string }>; totalCostUsd: number };
        };
        expect(body.data.totalCostUsd).toBe(0.0025);
        if (groupBy === "user") {
          expect(body.data.rows[0].label).toBe("Nguyễn Văn A");
        }
      }
    });
  });

  describe("POST /api/admin/ai/jobs/:id/cancel & GET /api/admin/ai/health", () => {
    it("cancels queued job (200) and returns 409 when job already finished", async () => {
      const { token: adminToken } = mockAuthUser("admin");
      const jobId = new mongoose.Types.ObjectId();

      vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ _id: jobId, status: "queued" }),
      } as never);
      vi.spyOn(AiJobModel, "findOneAndUpdate").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          type: "writing_feedback",
          status: "cancelled",
          attempts: 0,
          progress: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      } as never);

      const cancelOk = await fetch(`${baseUrl}/api/admin/ai/jobs/${jobId.toString()}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(cancelOk.status).toBe(200);
      const cancelJson = (await cancelOk.json()) as { data: { status: string } };
      expect(cancelJson.data.status).toBe("cancelled");

      // Cancel with targetRef syncs target feedback document to failed (AI-SPK-04)
      const targetAttemptId = new mongoose.Types.ObjectId();
      const targetSyncSpy = vi
        .spyOn(AiWritingFeedbackModel, "updateOne")
        .mockResolvedValueOnce({ acknowledged: true } as never);
      vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ _id: jobId, status: "running" }),
      } as never);
      vi.spyOn(AiJobModel, "findOneAndUpdate").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          type: "writing_feedback",
          status: "cancelled",
          requestedBy: new mongoose.Types.ObjectId(),
          targetRef: { kind: "attempt", id: targetAttemptId },
          attempts: 1,
          progress: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      } as never);
      const cancelWithTarget = await fetch(`${baseUrl}/api/admin/ai/jobs/${jobId.toString()}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(cancelWithTarget.status).toBe(200);
      expect(targetSyncSpy).toHaveBeenCalledWith(
        expect.objectContaining({ attemptId: targetAttemptId }),
        expect.objectContaining({ $set: expect.objectContaining({ status: "failed", jobId }) })
      );

      for (const terminalStatus of ["succeeded", "failed", "cancelled"] as const) {
        vi.spyOn(AiJobModel, "findById").mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue({ _id: jobId, status: terminalStatus }),
        } as never);
        const conflictRes = await fetch(
          `${baseUrl}/api/admin/ai/jobs/${jobId.toString()}/cancel`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${adminToken}` },
          }
        );
        expect(conflictRes.status).toBe(409);
      }
    });

    it("returns AI health summary for admin and preserves /api/health with AI disabled", async () => {
      (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY = undefined;
      (env as { AI_FEATURES_ENABLED: boolean }).AI_FEATURES_ENABLED = false;
      (env as { AI_WORKER_ENABLED: boolean }).AI_WORKER_ENABLED = false;

      const { token: adminToken } = mockAuthUser("admin");
      const lastOkAt = new Date("2026-12-06T08:00:00.000Z");
      const lastErrorAt = new Date("2026-12-06T09:00:00.000Z");

      vi.spyOn(AiSettingsModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(makeSettings({ lastOkAt, lastErrorAt })),
      } as never);
      vi.spyOn(AiJobModel, "countDocuments")
        .mockResolvedValueOnce(2 as never)
        .mockResolvedValueOnce(1 as never);

      const aiHealthRes = await fetch(`${baseUrl}/api/admin/ai/health`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(aiHealthRes.status).toBe(200);
      const aiHealth = (await aiHealthRes.json()) as {
        data: {
          configured: boolean;
          enabled: boolean;
          lastOkAt: string;
          lastErrorAt: string;
          worker: { enabled: boolean; queued: number; running: number };
        };
      };
      expect(aiHealth.data).toMatchObject({
        configured: false,
        enabled: false,
        lastOkAt: lastOkAt.toISOString(),
        lastErrorAt: lastErrorAt.toISOString(),
        worker: { enabled: false, queued: 2, running: 1 },
      });

      // Verify existing /api/health continues working cleanly
      mongoose.connection.db = {
        admin: () => ({ ping: vi.fn().mockResolvedValue({ ok: 1 }) }),
      } as unknown as typeof originalDatabase;
      vi.spyOn(minioClient, "bucketExists").mockResolvedValue(true);
      const appHealthRes = await fetch(`${baseUrl}/api/health`);
      expect(appHealthRes.status).toBe(200);
      const appHealth = (await appHealthRes.json()) as { data: { status: string } };
      expect(appHealth.data.status).toBe("ok");
    });
  });
});
