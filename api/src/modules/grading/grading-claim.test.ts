import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { UserModel } from "../users/user.model.js";
import { GRADING_CLAIM_TTL_MS, GradingClaimModel } from "./grading-claim.model.js";
import {
  acquireOrRefreshClaim,
  getAttemptForGrading,
  getPendingWritingSubmissions,
  gradeWriting,
  releaseClaim,
} from "./grading.service.js";
import { WritingReviewModel } from "./writing-review.model.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GradingClaimModel", () => {
  it("registers required paths, unique (attemptId, kind) index, and 0s TTL index on expiresAt", () => {
    expect(GradingClaimModel.modelName).toBe("GradingClaim");
    expect(GradingClaimModel.schema.path("attemptId")).toBeDefined();
    expect(GradingClaimModel.schema.path("kind")).toBeDefined();
    expect(GradingClaimModel.schema.path("teacherId")).toBeDefined();
    expect(GradingClaimModel.schema.path("teacherName")).toBeDefined();
    expect(GradingClaimModel.schema.path("claimedAt")).toBeDefined();
    expect(GradingClaimModel.schema.path("expiresAt")).toBeDefined();
    expect(GRADING_CLAIM_TTL_MS).toBe(5 * 60 * 1000);

    const indexes = GradingClaimModel.schema.indexes();
    const uniqueCompound = indexes.find(
      ([fields, opts]) =>
        opts?.unique === true &&
        (fields as { attemptId?: number; kind?: number }).attemptId === 1 &&
        (fields as { attemptId?: number; kind?: number }).kind === 1
    );
    expect(uniqueCompound).toBeDefined();

    const ttlIndex = indexes.find(
      ([fields, opts]) =>
        opts?.expireAfterSeconds === 0 &&
        (fields as { expiresAt?: number }).expiresAt === 1
    );
    expect(ttlIndex).toBeDefined();
  });
});

describe("GradingClaim lifecycle & gradeWriting conflict rules", () => {
  const teacherAId = new mongoose.Types.ObjectId();
  const teacherBId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();

  function mockAttemptForTeacher(ownerId: mongoose.Types.ObjectId) {
    return {
      _id: attemptId,
      studentId,
      status: "submitted",
      examId: { _id: new mongoose.Types.ObjectId(), createdBy: ownerId },
      assignmentId: null,
      skills: ["writing"],
      scores: {},
      save: vi.fn().mockResolvedValue(undefined),
    };
  }

  it("acquires a new claim with 5m TTL when none exists (heldByMe: true)", async () => {
    const mockAttempt = mockAttemptForTeacher(teacherAId);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ fullName: "Cô Lan" }),
      }),
    } as never);
    vi.spyOn(GradingClaimModel, "findOneAndUpdate")
      .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) } as never)
      .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    let createdPayload: Record<string, unknown> | undefined;
    vi.spyOn(GradingClaimModel, "create").mockImplementationOnce(((doc: Record<string, unknown>) => {
      createdPayload = doc;
      return Promise.resolve({
        toObject: () => ({ _id: new mongoose.Types.ObjectId(), ...doc }),
      });
    }) as never);

    const before = Date.now();
    const res = await acquireOrRefreshClaim(attemptId.toString(), "writing", {
      id: teacherAId.toString(),
      role: "teacher",
      teacherMode: "full",
    });

    expect(res.heldByMe).toBe(true);
    expect(res.claim.teacherId).toBe(teacherAId.toString());
    expect(res.claim.teacherName).toBe("Cô Lan");
    const ttlMs = res.claim.expiresAt.getTime() - res.claim.claimedAt.getTime();
    expect(ttlMs).toBe(GRADING_CLAIM_TTL_MS);
    expect(res.claim.expiresAt.getTime()).toBeGreaterThanOrEqual(before + GRADING_CLAIM_TTL_MS);
    expect(createdPayload).toBeDefined();
  });

  it("returns heldByMe: false with holder metadata when another active teacher holds the claim", async () => {
    const mockAttempt = mockAttemptForTeacher(teacherBId);
    const activeClaimDoc = {
      _id: new mongoose.Types.ObjectId(),
      attemptId,
      kind: "writing" as const,
      teacherId: teacherAId,
      teacherName: "Cô Lan",
      claimedAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() + 180_000),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ fullName: "Thầy Minh" }),
      }),
    } as never);
    vi.spyOn(GradingClaimModel, "findOneAndUpdate")
      .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) } as never)
      .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(activeClaimDoc),
    } as never);

    const res = await acquireOrRefreshClaim(attemptId.toString(), "writing", {
      id: teacherBId.toString(),
      role: "teacher",
      teacherMode: "full",
    });

    expect(res.heldByMe).toBe(false);
    expect(res.claim.teacherId).toBe(teacherAId.toString());
    expect(res.claim.teacherName).toBe("Cô Lan");
  });

  it("allows acquiring an expired claim immediately (even before Mongo TTL sweep)", async () => {
    const mockAttempt = mockAttemptForTeacher(teacherBId);
    const now = new Date();
    const takenOverDoc = {
      _id: new mongoose.Types.ObjectId(),
      attemptId,
      kind: "writing" as const,
      teacherId: teacherBId,
      teacherName: "Thầy Minh",
      claimedAt: now,
      expiresAt: new Date(now.getTime() + GRADING_CLAIM_TTL_MS),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ fullName: "Thầy Minh" }),
      }),
    } as never);
    vi.spyOn(GradingClaimModel, "findOneAndUpdate")
      .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) } as never)
      .mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(takenOverDoc) } as never);

    const res = await acquireOrRefreshClaim(attemptId.toString(), "writing", {
      id: teacherBId.toString(),
      role: "teacher",
      teacherMode: "full",
    });

    expect(res.heldByMe).toBe(true);
    expect(res.claim.teacherId).toBe(teacherBId.toString());
  });

  it("enforces releaseClaim permissions: holder succeeds, admin takeover succeeds, stranger gets 403, missing/expired gets 404", async () => {
    const claimDoc = {
      _id: new mongoose.Types.ObjectId(),
      attemptId,
      kind: "writing" as const,
      teacherId: teacherAId,
      teacherName: "Cô Lan",
      claimedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    };

    // Missing -> 404
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    await expect(
      releaseClaim(attemptId.toString(), "writing", { id: teacherAId.toString(), role: "teacher" })
    ).rejects.toThrow(NotFoundError);

    // Stranger teacher -> 403
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(claimDoc),
    } as never);
    await expect(
      releaseClaim(attemptId.toString(), "writing", { id: teacherBId.toString(), role: "teacher" })
    ).rejects.toThrow(ForbiddenError);

    // Admin takeover -> succeeds
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(claimDoc),
    } as never);
    const delSpy = vi
      .spyOn(GradingClaimModel, "deleteOne")
      .mockResolvedValueOnce({ deletedCount: 1 } as never);
    const adminRes = await releaseClaim(attemptId.toString(), "writing", {
      id: adminId.toString(),
      role: "admin",
    });
    expect(adminRes).toEqual({ released: true });
    expect(delSpy).toHaveBeenCalledWith({ _id: claimDoc._id, expiresAt: claimDoc.expiresAt });

    // Holder -> succeeds
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(claimDoc),
    } as never);
    vi.spyOn(GradingClaimModel, "deleteOne").mockResolvedValueOnce({ deletedCount: 1 } as never);
    const holderRes = await releaseClaim(attemptId.toString(), "writing", {
      id: teacherAId.toString(),
      role: "teacher",
    });
    expect(holderRes).toEqual({ released: true });
    expect(delSpy).toHaveBeenLastCalledWith(expect.objectContaining({ teacherId: teacherAId }));
  });

  it("rejects gradeWriting with 409 CONFLICT when another active teacher holds the claim", async () => {
    const mockAttempt = mockAttemptForTeacher(teacherBId);
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        kind: "writing",
        teacherId: teacherAId,
        teacherName: "Cô Lan",
        claimedAt: new Date(),
        expiresAt: new Date(Date.now() + 120_000),
      }),
    } as never);

    await expect(
      gradeWriting(
        { attemptId: attemptId.toString(), task1: { score: 6.5 } },
        teacherBId.toString(),
        "teacher",
        "full"
      )
    ).rejects.toThrow(ConflictError);
  });

  it("saves criteriaComments, keeps own claim alive on gradeWriting, and returns both in getAttemptForGrading", async () => {
    const mockAttempt = {
      ...mockAttemptForTeacher(teacherAId),
      studentId: { _id: studentId, fullName: "Học viên A" },
      resultDetails: [
        {
          questionId: new mongoose.Types.ObjectId(),
          groupType: "writing_task_1",
          skill: "writing",
          studentAnswer: "Task 1 essay",
          prompt: "Chart prompt",
          promptDoc: null,
          mediaIds: [],
        },
      ],
    };

    const ownClaim = {
      _id: new mongoose.Types.ObjectId(),
      attemptId,
      kind: "writing" as const,
      teacherId: teacherAId,
      teacherName: "Cô Lan",
      claimedAt: new Date(),
      expiresAt: new Date(Date.now() + 240_000),
    };

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(ownClaim),
    } as never);
    const deleteClaimSpy = vi.spyOn(GradingClaimModel, "deleteOne");
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);

    let persistedSet: Record<string, unknown> | undefined;
    vi.spyOn(WritingReviewModel, "findOneAndUpdate").mockImplementationOnce(((_f: unknown, update: unknown) => {
      persistedSet = (update as { $set: Record<string, unknown> }).$set;
      return Promise.resolve({ _id: new mongoose.Types.ObjectId() });
    }) as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);

    await gradeWriting(
      {
        attemptId: attemptId.toString(),
        task1: {
          score: 6.5,
          criteria: { ta: 6.5, cc: 6.5, lr: 6.5, gra: 6.5 },
          criteriaComments: { ta: "Overview clear", cc: "Good linking" },
        },
      },
      teacherAId.toString(),
      "teacher",
      "full"
    );

    expect(deleteClaimSpy).not.toHaveBeenCalled();
    expect((persistedSet?.task1 as { criteriaComments?: unknown })?.criteriaComments).toEqual({
      ta: "Overview clear",
      cc: "Good linking",
    });

    // Now verify getAttemptForGrading returns criteriaComments and claim metadata
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue(mockAttempt),
    } as never);
    vi.spyOn(WritingReviewModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        task1: {
          score: 6.5,
          criteria: { ta: 6.5, cc: 6.5, lr: 6.5, gra: 6.5 },
          criteriaComments: { ta: "Overview clear", cc: "Good linking" },
        },
      }),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([]) }),
    } as never);
    vi.spyOn(ClassModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) }),
    } as never);
    vi.spyOn(WritingReviewModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([]),
    } as never);
    vi.spyOn(GradingClaimModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(ownClaim),
    } as never);

    const view = await getAttemptForGrading(
      attemptId.toString(),
      teacherAId.toString(),
      "teacher",
      "full"
    );
    expect(view.existingReview?.task1?.criteriaComments).toEqual({
      ta: "Overview clear",
      cc: "Good linking",
    });
    expect(view.claim).toMatchObject({
      attemptId: attemptId.toString(),
      kind: "writing",
      teacherId: teacherAId.toString(),
      teacherName: "Cô Lan",
      heldByMe: true,
    });
  });

  it("attaches activeClaim on getPendingWritingSubmissions and passes excludeClaimed filter when requested", async () => {
    const examId = new mongoose.Types.ObjectId();
    const a1 = new mongoose.Types.ObjectId();
    const a2 = new mongoose.Types.ObjectId();
    const claimExpires = new Date(Date.now() + 180_000);

    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: examId, title: "Writing 1" }]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "aggregate").mockResolvedValueOnce([
      {
        metadata: [{ totalPending: 2 }],
        items: [
          {
            _id: a1,
            examId,
            submittedAt: new Date("2026-10-01"),
            suspicious: false,
            student: { fullName: "S1", email: "s1@test.com" },
          },
          {
            _id: a2,
            examId,
            submittedAt: new Date("2026-10-02"),
            suspicious: false,
            student: { fullName: "S2", email: "s2@test.com" },
          },
        ],
      },
    ] as never);
    vi.spyOn(GradingClaimModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            attemptId: a1,
            teacherId: teacherAId,
            teacherName: "Cô Lan",
            claimedAt: new Date("2026-10-03"),
            expiresAt: claimExpires,
          },
        ]),
      }),
    } as never);

    const listRes = await getPendingWritingSubmissions(adminId.toString(), "admin");
    expect(listRes.items[0].activeClaim).toMatchObject({
      teacherId: teacherAId.toString(),
      teacherName: "Cô Lan",
      expiresAt: claimExpires,
    });
    expect(listRes.items[1].activeClaim).toBeNull();

    // Now with excludeClaimed: "true" -> pipeline includes GradingClaimModel lookup
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: examId, title: "Writing 1" }]),
      }),
    } as never);
    let capturedPipeline: Array<Record<string, unknown>> = [];
    vi.spyOn(AttemptModel, "aggregate").mockImplementationOnce(((pipeline: unknown) => {
      capturedPipeline = pipeline as Array<Record<string, unknown>>;
      return Promise.resolve([{ metadata: [{ totalPending: 1 }], items: [] }]);
    }) as never);

    await getPendingWritingSubmissions(adminId.toString(), "admin", {
      excludeClaimed: "true",
    });

    const hasClaimLookup = capturedPipeline.some(
      (stage) =>
        "$lookup" in stage &&
        (stage.$lookup as { from?: string }).from === GradingClaimModel.collection.name
    );
    expect(hasClaimLookup).toBe(true);
  });

  it("denies acquireOrRefreshClaim if grader lacks writing permission", async () => {
    const graderId = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        status: "submitted",
        examId: { createdBy: adminId },
        assignmentId: null,
        skills: ["writing"],
      }),
    } as never);
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [studentId],
      classIds: [],
      canGradeWriting: false,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });

    await expect(
      acquireOrRefreshClaim(attemptId.toString(), "writing", {
        id: graderId.toString(),
        role: "teacher",
        teacherMode: "grader",
      })
    ).rejects.toThrow(ForbiddenError);
  });
});
