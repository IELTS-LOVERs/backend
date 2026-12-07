import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import * as aiGatewayService from "../ai-gateway/ai-gateway.service.js";
import { AiJobModel } from "../ai-gateway/ai-job.model.js";
import { aiQuotaService, type FeatureQuotaUsage } from "../ai-gateway/ai-quota.service.js";
import { AiSettingsModel, buildDefaultAiSettings } from "../ai-gateway/ai-settings.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import * as examService from "../exams/exam.service.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel, type IUser, type TeacherMode } from "../users/user.model.js";
import { ExamImportJobModel } from "./exam-import-job.model.js";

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

function makeQuota(): FeatureQuotaUsage {
  return {
    tier: "STAFF",
    daily: { used: 0, limit: null },
    monthly: { used: 0, limit: null },
    resetAt: new Date("2026-12-08T00:00:00.000Z"),
  };
}

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  teacherMode?: TeacherMode,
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
    ...(role === "teacher" && teacherMode
      ? {
          teacherProfile: {
            mode: teacherMode,
            assignedClassIds: [],
            assignedStudentIds: [],
            canGradeWriting: true,
            canGradeSpeaking: true,
            canGradePaidRequests: false,
          },
        }
      : {}),
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => ({
    select: vi.fn().mockImplementation(() => {
      const res = Promise.resolve(user) as Promise<IUser> & {
        lean: () => Promise<IUser>;
      };
      res.lean = vi.fn().mockResolvedValue(user);
      return res;
    }),
  })) as never);

  return { id, user, token: signAccessToken(user, sessionId) };
}

describe("exam-import routes", () => {
  const prevAiEnabled = env.AI_FEATURES_ENABLED;

  beforeEach(() => {
    invalidateAuthUserCache();
    env.AI_FEATURES_ENABLED = true;
    vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
    } as never);
    vi.spyOn(aiQuotaService, "getUsage").mockResolvedValue({
      items: {
        writing_feedback: makeQuota(),
        speaking_feedback: makeQuota(),
        dictionary_ai: makeQuota(),
        exam_import: makeQuota(),
      },
    });
  });

  afterEach(() => {
    invalidateAuthUserCache();
    env.AI_FEATURES_ENABLED = prevAiEnabled;
    vi.restoreAllMocks();
  });

  it("enforces RBAC: 401 unauthenticated, 403 student, 403 TEACHER_MODE_FORBIDDEN for grader across all routes", async () => {
    const jobId = new mongoose.Types.ObjectId().toString();

    const unauthRes = await fetch(`${baseUrl}/api/exam-imports`);
    expect(unauthRes.status).toBe(401);

    const { token: studentToken } = mockAuthUser("student");
    const studentRes = await fetch(`${baseUrl}/api/exam-imports`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(studentRes.status).toBe(403);

    invalidateAuthUserCache();
    const { token: graderToken } = mockAuthUser("teacher", "grader");
    const routes: Array<[string, string, unknown?]> = [
      ["POST", "/api/exam-imports", { sourceType: "text", rawText: "Sample" }],
      ["GET", "/api/exam-imports"],
      ["GET", `/api/exam-imports/${jobId}`],
      ["PATCH", `/api/exam-imports/${jobId}/draft`, { draft: { title: "ABC", sections: [] } }],
      ["POST", `/api/exam-imports/${jobId}/commit`, {}],
      ["POST", `/api/exam-imports/${jobId}/retry`],
      ["DELETE", `/api/exam-imports/${jobId}`],
    ];

    for (const [method, path, body] of routes) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${graderToken}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe("TEACHER_MODE_FORBIDDEN");
    }
  });

  it("POST /api/exam-imports validates payload (400 VALIDATION_ERROR) and creates job returning 202", async () => {
    const { id: teacherId, token } = mockAuthUser("teacher", "full");
    const mediaId = new mongoose.Types.ObjectId();
    const jobId = new mongoose.Types.ObjectId();
    const aiJobId = new mongoose.Types.ObjectId();

    const badRes = await fetch(`${baseUrl}/api/exam-imports`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { error?: { code?: string } };
    expect(badJson.error?.code).toBe("VALIDATION_ERROR");

    vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: mediaId,
        uploadedBy: teacherId,
        status: "confirmed",
        mimeType: "application/pdf",
        originalName: "ielts.pdf",
        size: 12345,
      }),
    } as never);
    vi.spyOn(ExamImportJobModel, "create").mockResolvedValueOnce({
      _id: jobId,
      createdBy: teacherId,
      status: "uploaded",
      sourceType: "pdf",
      save: vi.fn().mockResolvedValue(undefined),
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockResolvedValueOnce({
      id: aiJobId.toString(),
      type: "exam_import_parse",
      status: "queued",
      progress: 0,
      attempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const okRes = await fetch(`${baseUrl}/api/exam-imports`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mediaId: mediaId.toString(),
        hints: { kind: "practice", skill: "reading" },
      }),
    });
    expect(okRes.status).toBe(202);
    const okJson = (await okRes.json()) as {
      success: boolean;
      data: { id: string; status: string; aiJobId: string; quota: unknown };
    };
    expect(okJson.success).toBe(true);
    expect(okJson.data).toMatchObject({
      id: jobId.toString(),
      status: "uploaded",
      aiJobId: aiJobId.toString(),
    });
    expect(okJson.data.quota).toBeDefined();
  });

  it("handles GET list, GET detail, PATCH draft, POST commit (201 & 409 double-commit), POST retry (202), and DELETE (200)", async () => {
    const { id: teacherId, token } = mockAuthUser("teacher", "full");
    const jobId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const aiJobId = new mongoose.Types.ObjectId();

    const sampleDraft = {
      title: "Reading Test 1",
      kind: "practice" as const,
      durationMinutes: 60,
      sections: [
        {
          skill: "reading" as const,
          part: 1,
          title: "Passage 1",
          questionGroups: [
            {
              groupType: "true_false_not_given" as const,
              instructions: "Read",
              config: {},
              questions: [
                {
                  questionNumber: 1,
                  prompt: "Q1",
                  acceptedAnswers: ["TRUE"],
                  points: 1,
                },
              ],
            },
          ],
        },
      ],
    };

    // GET /api/exam-imports
    vi.spyOn(ExamImportJobModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValue({
        skip: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValue([
              {
                _id: jobId,
                createdBy: teacherId,
                status: "ready",
                sourceType: "pdf",
                source: { originalName: "ielts.pdf", size: 1000 },
                hints: { kind: "practice" },
                warnings: [],
                attemptCount: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
              },
            ]),
          }),
        }),
      }),
    } as never);
    vi.spyOn(ExamImportJobModel, "countDocuments").mockResolvedValueOnce(1 as never);

    const listRes = await fetch(`${baseUrl}/api/exam-imports?page=1&limit=10`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      data: { items: Array<{ id: string }>; pagination: { total: number } };
    };
    expect(listJson.data.items).toHaveLength(1);
    expect(listJson.data.pagination.total).toBe(1);

    // GET /api/exam-imports/:id
    vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: jobId,
        createdBy: teacherId,
        status: "ready",
        sourceType: "pdf",
        source: { originalName: "ielts.pdf", size: 1000 },
        hints: { kind: "practice" },
        draft: sampleDraft,
        warnings: [],
        attemptCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never);
    const detailRes = await fetch(`${baseUrl}/api/exam-imports/${jobId.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(detailRes.status).toBe(200);

    // PATCH /api/exam-imports/:id/draft
    vi.spyOn(ExamImportJobModel, "findById").mockResolvedValueOnce({
      _id: jobId,
      createdBy: teacherId,
      status: "ready",
      draft: sampleDraft,
      warnings: [],
      save: vi.fn().mockResolvedValue(undefined),
    } as never);
    const patchRes = await fetch(`${baseUrl}/api/exam-imports/${jobId.toString()}/draft`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ draft: sampleDraft }),
    });
    expect(patchRes.status).toBe(200);

    // POST /api/exam-imports/:id/commit -> 201
    vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: jobId,
        createdBy: teacherId,
        status: "ready",
        draft: sampleDraft,
      }),
    } as never);
    vi.spyOn(examService, "create").mockResolvedValueOnce({
      id: examId.toString(),
      title: "Reading Test 1",
      durationMinutes: 60,
      status: "draft",
      kind: "practice",
      scoringMode: "raw",
      disableTextSelection: false,
      isPremium: false,
      sectionsCount: 1,
      type: "practice",
    });
    vi.spyOn(ExamImportJobModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: jobId,
      status: "committed",
      examId,
    } as never);

    const commitRes = await fetch(`${baseUrl}/api/exam-imports/${jobId.toString()}/commit`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(commitRes.status).toBe(201);
    const commitJson = (await commitRes.json()) as { data: { examId: string } };
    expect(commitJson.data.examId).toBe(examId.toString());

    // Double commit -> 409 IMPORT_ALREADY_COMMITTED
    vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: jobId,
        createdBy: teacherId,
        status: "committed",
        draft: sampleDraft,
      }),
    } as never);
    const doubleCommitRes = await fetch(`${baseUrl}/api/exam-imports/${jobId.toString()}/commit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(doubleCommitRes.status).toBe(409);
    const doubleCommitJson = (await doubleCommitRes.json()) as { error?: { code?: string } };
    expect(doubleCommitJson.error?.code).toBe("IMPORT_ALREADY_COMMITTED");

    // POST /api/exam-imports/:id/retry -> 202
    vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: jobId,
        createdBy: teacherId,
        status: "failed",
        attemptCount: 0,
      }),
    } as never);
    vi.spyOn(AiJobModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(ExamImportJobModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: jobId,
      createdBy: teacherId,
      status: "uploaded",
      attemptCount: 1,
    } as never);
    vi.spyOn(aiGatewayService, "enqueueAiJob").mockResolvedValueOnce({
      id: aiJobId.toString(),
      type: "exam_import_parse",
      status: "queued",
      progress: 0,
      attempts: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.spyOn(ExamImportJobModel, "updateOne").mockResolvedValueOnce({} as never);

    const retryRes = await fetch(`${baseUrl}/api/exam-imports/${jobId.toString()}/retry`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(retryRes.status).toBe(202);

    // DELETE /api/exam-imports/:id -> 200
    vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: jobId,
        createdBy: teacherId,
        status: "committed",
      }),
    } as never);
    vi.spyOn(ExamImportJobModel, "findByIdAndDelete").mockResolvedValueOnce({} as never);

    const delRes = await fetch(`${baseUrl}/api/exam-imports/${jobId.toString()}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { data: { deleted: boolean } };
    expect(delJson.data.deleted).toBe(true);
  });
});
