import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import * as aiGatewayService from "../ai-gateway/ai-gateway.service.js";
import { AiJobModel } from "../ai-gateway/ai-job.model.js";
import { aiQuotaService, type FeatureQuotaUsage } from "../ai-gateway/ai-quota.service.js";
import { AiSettingsModel, buildDefaultAiSettings } from "../ai-gateway/ai-settings.model.js";
import type { CreateExamBody } from "../exams/exam.validation.js";
import { ExamModel } from "../exams/exam.model.js";
import * as examService from "../exams/exam.service.js";
import { MediaModel } from "../media/media.model.js";
import { MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES } from "../media/media.validation.js";
import { ExamImportJobModel } from "./exam-import-job.model.js";
import {
  commitExamImportJob,
  createExamImportJob,
  deleteExamImportJob,
  getExamImportJobById,
  listExamImportJobs,
  patchExamImportDraft,
  retryExamImportJob,
} from "./exam-import.service.js";

function makeQuota(): FeatureQuotaUsage {
  return {
    tier: "STAFF",
    daily: { used: 0, limit: null },
    monthly: { used: 0, limit: null },
    resetAt: new Date("2026-12-08T00:00:00.000Z"),
  };
}

function makeValidDraft(overrides: Partial<CreateExamBody> = {}): CreateExamBody {
  return {
    title: "Cambridge 18 Test 1",
    kind: "practice",
    durationMinutes: 60,
    sections: [
      {
        skill: "reading",
        part: 1,
        title: "Passage 1",
        passageText: "Sample passage",
        questionGroups: [
          {
            groupType: "true_false_not_given",
            instructions: "Do the following statements agree?",
            config: {},
            questions: [
              {
                questionNumber: 5,
                prompt: "Statement 1",
                acceptedAnswers: ["TRUE"],
                points: 1,
              },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("exam-import.service", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const otherTeacherId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const prevAiEnabled = env.AI_FEATURES_ENABLED;

  beforeEach(() => {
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
    env.AI_FEATURES_ENABLED = prevAiEnabled;
    vi.restoreAllMocks();
  });

  describe("createExamImportJob", () => {
    it("creates a job for a confirmed DOCX media, enqueues exam_import_parse, and returns 202 payload", async () => {
      const mediaId = new mongoose.Types.ObjectId();
      const jobId = new mongoose.Types.ObjectId();
      const aiJobId = new mongoose.Types.ObjectId();

      vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: mediaId,
          uploadedBy: teacherId,
          status: "confirmed",
          type: "document",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          originalName: "cam18.docx",
          size: 5120,
        }),
      } as never);

      const savedDoc = {
        _id: jobId,
        createdBy: teacherId,
        status: "uploaded",
        sourceType: "docx",
        aiJobId: undefined as mongoose.Types.ObjectId | undefined,
        save: vi.fn().mockResolvedValue(undefined),
      };
      const createSpy = vi
        .spyOn(ExamImportJobModel, "create")
        .mockResolvedValueOnce(savedDoc as never);

      const enqueueSpy = vi.spyOn(aiGatewayService, "enqueueAiJob").mockResolvedValueOnce({
        id: aiJobId.toString(),
        type: "exam_import_parse",
        status: "queued",
        progress: 0,
        attempts: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const result = await createExamImportJob(
        {
          mediaId: mediaId.toString(),
          hints: { kind: "mock", skill: "reading", title: "Cam 18" },
        },
        { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
      );

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          createdBy: teacherId,
          status: "uploaded",
          sourceType: "docx",
          source: expect.objectContaining({
            mediaId,
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            originalName: "cam18.docx",
            size: 5120,
          }),
          hints: { kind: "mock", skill: "reading", title: "Cam 18" },
        })
      );
      expect(enqueueSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "exam_import_parse",
          feature: "exam_import",
          requestedBy: teacherId.toString(),
          targetRef: { kind: "import_job", id: jobId },
        })
      );
      expect(savedDoc.aiJobId?.toString()).toBe(aiJobId.toString());
      expect(savedDoc.save).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        id: jobId.toString(),
        status: "uploaded",
        aiJobId: aiJobId.toString(),
        quota: expect.objectContaining({ tier: "STAFF" }),
      });
    });

    it("rejects unconfirmed, unsupported mime, oversized (>20MB), missing, or unowned media", async () => {
      const mediaId = new mongoose.Types.ObjectId();

      // Missing -> 404
      vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      } as never);
      await expect(
        createExamImportJob(
          { mediaId: mediaId.toString(), hints: { kind: "practice" } },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toThrow(NotFoundError);

      // Unowned -> 403
      vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: mediaId,
          uploadedBy: otherTeacherId,
          status: "confirmed",
          mimeType: "application/pdf",
          originalName: "x.pdf",
          size: 1000,
        }),
      } as never);
      await expect(
        createExamImportJob(
          { mediaId: mediaId.toString(), hints: { kind: "practice" } },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toThrow(ForbiddenError);

      // Pending status -> 400 IMPORT_UNSUPPORTED_FILE
      vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: mediaId,
          uploadedBy: teacherId,
          status: "pending",
          mimeType: "application/pdf",
          originalName: "x.pdf",
          size: 1000,
        }),
      } as never);
      await expect(
        createExamImportJob(
          { mediaId: mediaId.toString(), hints: { kind: "practice" } },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toMatchObject({ statusCode: 400, errorCode: "IMPORT_UNSUPPORTED_FILE" });

      // Wrong mime -> 400 IMPORT_UNSUPPORTED_FILE
      vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: mediaId,
          uploadedBy: teacherId,
          status: "confirmed",
          mimeType: "audio/mpeg",
          originalName: "x.mp3",
          size: 1000,
        }),
      } as never);
      await expect(
        createExamImportJob(
          { mediaId: mediaId.toString(), hints: { kind: "practice" } },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toMatchObject({ statusCode: 400, errorCode: "IMPORT_UNSUPPORTED_FILE" });

      // Oversized > 20MB -> 400 IMPORT_UNSUPPORTED_FILE
      vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: mediaId,
          uploadedBy: teacherId,
          status: "confirmed",
          mimeType: "application/pdf",
          originalName: "huge.pdf",
          size: MAX_DOCUMENT_BYTES + 1,
        }),
      } as never);
      await expect(
        createExamImportJob(
          { mediaId: mediaId.toString(), hints: { kind: "practice" } },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toMatchObject({ statusCode: 400, errorCode: "IMPORT_UNSUPPORTED_FILE" });
    });

    it("creates jobs for sourceType=images and sourceType=text, and rejects invalid image media", async () => {
      const img1 = new mongoose.Types.ObjectId();
      const img2 = new mongoose.Types.ObjectId();
      const jobId = new mongoose.Types.ObjectId();
      const aiJobId = new mongoose.Types.ObjectId();

      // Images source: admin can use any teacher's confirmed images
      vi.spyOn(MediaModel, "find").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            _id: img1,
            uploadedBy: teacherId,
            status: "confirmed",
            mimeType: "image/png",
            originalName: "p1.png",
            size: 1000,
          },
          {
            _id: img2,
            uploadedBy: teacherId,
            status: "confirmed",
            mimeType: "image/webp",
            originalName: "p2.webp",
            size: 2000,
          },
        ]),
      } as never);

      vi.spyOn(ExamImportJobModel, "create").mockResolvedValueOnce({
        _id: jobId,
        status: "uploaded",
        sourceType: "images",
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

      const imgResult = await createExamImportJob(
        {
          sourceType: "images",
          mediaIds: [img1.toString(), img2.toString()],
          hints: { kind: "practice" },
        },
        { id: adminId.toString(), role: "admin" }
      );
      expect(imgResult.status).toBe("uploaded");

      // Oversized image -> IMPORT_UNSUPPORTED_FILE
      vi.spyOn(MediaModel, "find").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            _id: img1,
            uploadedBy: teacherId,
            status: "confirmed",
            mimeType: "image/png",
            originalName: "huge.png",
            size: MAX_IMAGE_BYTES + 1,
          },
        ]),
      } as never);
      await expect(
        createExamImportJob(
          {
            sourceType: "images",
            mediaIds: [img1.toString()],
            hints: { kind: "practice" },
          },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toMatchObject({ errorCode: "IMPORT_UNSUPPORTED_FILE" });

      // Text source
      vi.spyOn(ExamImportJobModel, "create").mockResolvedValueOnce({
        _id: jobId,
        status: "uploaded",
        sourceType: "text",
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
      const textResult = await createExamImportJob(
        {
          sourceType: "text",
          rawText: "Reading Passage 1\nQuestion 1: ...",
          hints: { kind: "practice", title: "Pasted Exam" },
        },
        { id: teacherId.toString(), role: "teacher" }
      );
      expect(textResult.status).toBe("uploaded");
    });

    it("throws AI_DISABLED when AI_FEATURES_ENABLED is false", async () => {
      env.AI_FEATURES_ENABLED = false;
      await expect(
        createExamImportJob(
          { sourceType: "text", rawText: "Some exam text", hints: { kind: "practice" } },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toBeInstanceOf(ServiceUnavailableError);
    });
  });

  describe("listExamImportJobs & getExamImportJobById", () => {
    it("scopes list to createdBy for teachers, allows all for admin, and enforces ownership on getById", async () => {
      const jobId = new mongoose.Types.ObjectId();
      const jobDoc = {
        _id: jobId,
        createdBy: teacherId,
        status: "ready",
        sourceType: "pdf",
        source: { originalName: "test.pdf", size: 2048 },
        hints: { kind: "practice" },
        warnings: [{ path: "sections.0", code: "needs_audio", message: "Missing" }],
        attemptCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      let capturedFilter: Record<string, unknown> = {};
      vi.spyOn(ExamImportJobModel, "find").mockImplementationOnce((filter: unknown) => {
        capturedFilter = filter as Record<string, unknown>;
        return {
          sort: vi.fn().mockReturnValue({
            skip: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                lean: vi.fn().mockResolvedValue([jobDoc]),
              }),
            }),
          }),
        } as never;
      });
      vi.spyOn(ExamImportJobModel, "countDocuments").mockResolvedValueOnce(1 as never);

      const listRes = await listExamImportJobs(
        { page: 1, limit: 20, status: "ready" },
        { id: teacherId.toString(), role: "teacher" }
      );
      expect(String(capturedFilter.createdBy)).toBe(teacherId.toString());
      expect(capturedFilter.status).toBe("ready");
      expect(listRes.items).toHaveLength(1);
      expect(listRes.items[0].warningsCount).toBe(1);
      expect(listRes.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });

      // Admin sees all
      let adminFilter: Record<string, unknown> = {};
      vi.spyOn(ExamImportJobModel, "find").mockImplementationOnce((filter: unknown) => {
        adminFilter = filter as Record<string, unknown>;
        return {
          sort: vi.fn().mockReturnValue({
            skip: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                lean: vi.fn().mockResolvedValue([]),
              }),
            }),
          }),
        } as never;
      });
      vi.spyOn(ExamImportJobModel, "countDocuments").mockResolvedValueOnce(0 as never);
      await listExamImportJobs({ page: 1, limit: 20 }, { id: adminId.toString(), role: "admin" });
      expect(adminFilter.createdBy).toBeUndefined();

      // getById: non-owner teacher -> 403
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(jobDoc),
      } as never);
      await expect(
        getExamImportJobById(jobId.toString(), { id: otherTeacherId.toString(), role: "teacher" })
      ).rejects.toThrow(ForbiddenError);

      // getById: admin -> 200
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(jobDoc),
      } as never);
      const detail = await getExamImportJobById(jobId.toString(), {
        id: adminId.toString(),
        role: "admin",
      });
      expect(detail.id).toBe(jobId.toString());
    });
  });

  describe("patchExamImportDraft", () => {
    it("rejects committed jobs with 409 IMPORT_ALREADY_COMMITTED and recomputes warnings on ready jobs", async () => {
      const jobId = new mongoose.Types.ObjectId();

      vi.spyOn(ExamImportJobModel, "findById").mockResolvedValueOnce({
        _id: jobId,
        createdBy: teacherId,
        status: "committed",
      } as never);
      await expect(
        patchExamImportDraft(
          jobId.toString(),
          { draft: makeValidDraft() },
          { id: teacherId.toString(), role: "teacher" }
        )
      ).rejects.toMatchObject({ statusCode: 409, errorCode: "IMPORT_ALREADY_COMMITTED" });

      // Ready job: draft with missing answer -> warning emitted, then fixed -> warning cleared
      const jobDoc = {
        _id: jobId,
        createdBy: teacherId,
        status: "ready",
        draft: makeValidDraft(),
        warnings: [
          { path: "sections.0.questionGroups.0.questions.0", code: "missing_answer", message: "Old" },
        ],
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(ExamImportJobModel, "findById").mockResolvedValueOnce(jobDoc as never);

      const patched = await patchExamImportDraft(
        jobId.toString(),
        { draft: makeValidDraft() },
        { id: teacherId.toString(), role: "teacher" }
      );
      expect(patched.warnings).toEqual([]);
      expect(patched.draft.sections[0].questionGroups[0].questions[0].questionNumber).toBe(1);
      expect(jobDoc.save).toHaveBeenCalledTimes(1);
    });
  });

  describe("commitExamImportJob", () => {
    it("commits a ready job via examService.create and atomically updates status to committed", async () => {
      const jobId = new mongoose.Types.ObjectId();
      const createdExamId = new mongoose.Types.ObjectId();
      const draft = makeValidDraft();

      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "ready",
          draft,
        }),
      } as never);

      const createExamSpy = vi.spyOn(examService, "create").mockResolvedValueOnce({
        id: createdExamId.toString(),
        title: "Custom Title",
        durationMinutes: 60,
        status: "draft",
        kind: "practice",
        scoringMode: "raw",
        disableTextSelection: false,
        isPremium: false,
        sectionsCount: 1,
        type: "practice",
      });

      const atomicUpdateSpy = vi
        .spyOn(ExamImportJobModel, "findOneAndUpdate")
        .mockResolvedValueOnce({
          _id: jobId,
          status: "committed",
          examId: createdExamId,
        } as never);

      const res = await commitExamImportJob(
        jobId.toString(),
        { title: "Custom Title" },
        { id: teacherId.toString(), role: "teacher" }
      );

      expect(res).toEqual({ examId: createdExamId.toString() });
      expect(createExamSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Custom Title",
          sections: expect.arrayContaining([
            expect.objectContaining({
              questionGroups: expect.arrayContaining([
                expect.objectContaining({
                  questions: expect.arrayContaining([
                    expect.objectContaining({ questionNumber: 1 }),
                  ]),
                }),
              ]),
            }),
          ]),
        }),
        teacherId.toString()
      );
      expect(atomicUpdateSpy).toHaveBeenCalledWith(
        { _id: jobId, status: "ready" },
        expect.objectContaining({
          $set: expect.objectContaining({
            status: "committed",
            examId: createdExamId,
          }),
        }),
        { returnDocument: "after" }
      );
    });

    it("rejects already committed or non-ready jobs with 409 IMPORT_ALREADY_COMMITTED and cleans up on race loss", async () => {
      const jobId = new mongoose.Types.ObjectId();
      const orphanExamId = new mongoose.Types.ObjectId();

      // Already committed -> 409 IMPORT_ALREADY_COMMITTED
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "committed",
          draft: makeValidDraft(),
        }),
      } as never);
      await expect(
        commitExamImportJob(jobId.toString(), {}, { id: teacherId.toString(), role: "teacher" })
      ).rejects.toMatchObject({ statusCode: 409, errorCode: "IMPORT_ALREADY_COMMITTED" });

      // Other non-ready statuses (uploaded/extracting/parsing/failed) -> 409 CONFLICT
      for (const nonReadyStatus of ["uploaded", "extracting", "parsing", "failed"] as const) {
        vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue({
            _id: jobId,
            createdBy: teacherId,
            status: nonReadyStatus,
            draft: makeValidDraft(),
          }),
        } as never);
        await expect(
          commitExamImportJob(jobId.toString(), {}, { id: teacherId.toString(), role: "teacher" })
        ).rejects.toMatchObject({ statusCode: 409, errorCode: "CONFLICT" });
      }

      // Atomic race loss -> cleans up created exam and throws 409 IMPORT_ALREADY_COMMITTED
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "ready",
          draft: makeValidDraft(),
        }),
      } as never);
      vi.spyOn(examService, "create").mockResolvedValueOnce({
        id: orphanExamId.toString(),
        title: "Race Exam",
        durationMinutes: 60,
        status: "draft",
        kind: "practice",
        scoringMode: "raw",
        disableTextSelection: false,
        isPremium: false,
        sectionsCount: 1,
        type: "practice",
      });
      vi.spyOn(ExamImportJobModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
      const cleanupSpy = vi
        .spyOn(ExamModel, "findByIdAndDelete")
        .mockResolvedValueOnce({} as never);

      await expect(
        commitExamImportJob(jobId.toString(), {}, { id: teacherId.toString(), role: "teacher" })
      ).rejects.toMatchObject({ statusCode: 409, errorCode: "IMPORT_ALREADY_COMMITTED" });
      expect(cleanupSpy).toHaveBeenCalledWith(orphanExamId.toString());
    });
  });

  describe("retryExamImportJob & deleteExamImportJob", () => {
    it("retries failed jobs up to attemptCount < 3 and rejects >= 3 with 409", async () => {
      const jobId = new mongoose.Types.ObjectId();
      const aiJobId = new mongoose.Types.ObjectId();

      // attemptCount === 3 -> 409 ConflictError
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "failed",
          attemptCount: 3,
        }),
      } as never);
      await expect(
        retryExamImportJob(jobId.toString(), { id: teacherId.toString(), role: "teacher" })
      ).rejects.toBeInstanceOf(ConflictError);

      // Active previous AiJob still queued/running -> 409 CONFLICT before claiming retry
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "failed",
          attemptCount: 1,
          aiJobId,
        }),
      } as never);
      const aiJobExistsSpy = vi
        .spyOn(AiJobModel, "exists")
        .mockResolvedValueOnce({ _id: aiJobId } as never);
      const claimSpy = vi.spyOn(ExamImportJobModel, "findOneAndUpdate");
      const enqueueSpy = vi.spyOn(aiGatewayService, "enqueueAiJob");

      await expect(
        retryExamImportJob(jobId.toString(), { id: teacherId.toString(), role: "teacher" })
      ).rejects.toMatchObject({
        statusCode: 409,
        errorCode: "CONFLICT",
        message: "Tác vụ phân tích AI trước đó vẫn đang chạy.",
      });
      expect(aiJobExistsSpy).toHaveBeenCalled();
      expect(claimSpy).not.toHaveBeenCalled();
      expect(enqueueSpy).not.toHaveBeenCalled();

      // attemptCount === 1 and no active AiJob -> increments to 2 and re-enqueues
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "failed",
          attemptCount: 1,
        }),
      } as never);
      vi.spyOn(AiJobModel, "exists").mockResolvedValueOnce(null);
      vi.spyOn(ExamImportJobModel, "findOneAndUpdate").mockResolvedValueOnce({
        _id: jobId,
        createdBy: teacherId,
        status: "uploaded",
        attemptCount: 2,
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
      const updateAiIdSpy = vi
        .spyOn(ExamImportJobModel, "updateOne")
        .mockResolvedValueOnce({} as never);

      const retried = await retryExamImportJob(jobId.toString(), {
        id: teacherId.toString(),
        role: "teacher",
      });
      expect(retried).toEqual({
        id: jobId.toString(),
        status: "uploaded",
        aiJobId: aiJobId.toString(),
        attemptCount: 2,
      });
      expect(updateAiIdSpy).toHaveBeenCalled();
    });

    it("deletes job and removes extracted.storageKey on MinIO only when not committed", async () => {
      const jobId = new mongoose.Types.ObjectId();
      const storageKey = `imports/${jobId.toString()}/extracted.json`;

      // Non-committed -> removes S3 object
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "ready",
          extracted: { storageKey },
        }),
      } as never);
      vi.spyOn(ExamImportJobModel, "findByIdAndDelete").mockResolvedValueOnce({} as never);
      const removeSpy = vi.spyOn(minioClient, "removeObject").mockResolvedValueOnce(undefined as never);

      const delReady = await deleteExamImportJob(jobId.toString(), {
        id: teacherId.toString(),
        role: "teacher",
      });
      expect(delReady).toEqual({ deleted: true });
      expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, storageKey);

      // Committed -> does NOT remove S3 object
      removeSpy.mockClear();
      vi.spyOn(ExamImportJobModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: jobId,
          createdBy: teacherId,
          status: "committed",
          extracted: { storageKey },
        }),
      } as never);
      vi.spyOn(ExamImportJobModel, "findByIdAndDelete").mockResolvedValueOnce({} as never);

      const delCommitted = await deleteExamImportJob(jobId.toString(), {
        id: teacherId.toString(),
        role: "teacher",
      });
      expect(delCommitted).toEqual({ deleted: true });
      expect(removeSpy).not.toHaveBeenCalled();
    });

    it("throws BadRequestError on invalid ObjectId", async () => {
      await expect(
        getExamImportJobById("not-an-id", { id: teacherId.toString(), role: "teacher" })
      ).rejects.toBeInstanceOf(BadRequestError);
    });
  });
});
