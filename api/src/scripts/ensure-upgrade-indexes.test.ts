import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UPGRADE_INDEX_SPECS,
  runEnsureUpgradeIndexes,
} from "./ensure-upgrade-indexes.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ensure-upgrade-indexes script", () => {
  it("creates all Phase 3, 4, 5 & 6 indexes when missing", async () => {
    const createIndexByCollection = new Map<string, ReturnType<typeof vi.fn>>();

    vi.spyOn(mongoose.connection, "collection").mockImplementation((name: string) => {
      if (!createIndexByCollection.has(name)) {
        createIndexByCollection.set(name, vi.fn().mockResolvedValue("ok"));
      }
      return {
        indexes: vi.fn().mockResolvedValue([]),
        createIndex: createIndexByCollection.get(name)!,
      } as never;
    });

    const result = await runEnsureUpgradeIndexes(false);

    expect(result.checked).toBe(UPGRADE_INDEX_SPECS.length);
    expect(result.checked).toBe(UPGRADE_INDEX_SPECS.length);
    expect(result.created).toBe(UPGRADE_INDEX_SPECS.length);
    expect(result.skipped).toBe(0);

    expect(createIndexByCollection.get("ai_jobs")).toHaveBeenCalledWith(
      { idempotencyKey: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { status: { $in: ["queued", "running"] } },
        background: true,
      })
    );
    expect(createIndexByCollection.get("ai_usage_logs")).toHaveBeenCalledWith(
      { userId: 1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("ai_quota_counters")).toHaveBeenCalledWith(
      { userId: 1, feature: 1, periodKey: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("gradingclaims")).toHaveBeenCalledWith(
      { attemptId: 1, kind: 1 },
      expect.objectContaining({ unique: true, background: true })
    );

    expect(createIndexByCollection.get("users")).toHaveBeenCalledWith(
      { googleSub: 1 },
      expect.objectContaining({ unique: true, sparse: true, background: true })
    );
    expect(createIndexByCollection.get("paymentorders")).toHaveBeenCalledWith(
      { orderCode: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("paymentwebhookevents")).toHaveBeenCalledWith(
      { provider: 1, eventId: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("teachergradingrequests")).toHaveBeenCalledWith(
      { attemptId: 1, skill: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: {
          status: { $in: ["pending_assignment", "queued", "assigned"] },
        },
        background: true,
      })
    );

    expect(createIndexByCollection.get("writingrevisions")).toHaveBeenCalledWith(
      { attemptId: 1, task: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("writingrevisions")).toHaveBeenCalledWith(
      { studentId: 1, attemptId: 1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("aiwritingfeedbacks")).toHaveBeenCalledWith(
      { attemptId: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("aiwritingfeedbacks")).toHaveBeenCalledWith(
      { studentId: 1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("aiwritingfeedbacks")).toHaveBeenCalledWith(
      { jobId: 1 },
      expect.objectContaining({ sparse: true, background: true })
    );

    expect(createIndexByCollection.get("exams")).toHaveBeenCalledWith(
      { "curriculum.collectionName": 1, "curriculum.orderIndex": 1 },
      expect.objectContaining({ background: true })
    );

    expect(createIndexByCollection.get("exams")).toHaveBeenCalledWith(
      { kind: 1, status: 1, topicTags: 1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("exams")).toHaveBeenCalledWith(
      { kind: 1, status: 1, "stats.submittedAttemptCount": -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("dictionarylexicons")).toHaveBeenCalledWith(
      { dir: 1, key: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("dictionarycaches")).toHaveBeenCalledWith(
      { expiresAt: 1 },
      expect.objectContaining({ expireAfterSeconds: 0, background: true })
    );
    expect(createIndexByCollection.get("uservocabularies")).toHaveBeenCalledWith(
      { userId: 1, key: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("uservocabularies")).toHaveBeenCalledWith(
      { audioMediaId: 1 },
      expect.objectContaining({ sparse: true, background: true })
    );
    expect(createIndexByCollection.get("vocabularyreviewlogs")).toHaveBeenCalledWith(
      { reviewedAt: 1 },
      expect.objectContaining({ expireAfterSeconds: 365 * 86400, background: true })
    );
    expect(createIndexByCollection.get("speakingrecordings")).toHaveBeenCalledWith(
      { attemptId: 1, questionId: 1, isSelected: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { isSelected: true },
        background: true,
      })
    );
    expect(createIndexByCollection.get("speakingevaluations")).toHaveBeenCalledWith(
      { attemptId: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { attemptId: { $exists: true } },
        background: true,
      })
    );
    expect(createIndexByCollection.get("aispeakingfeedbacks")).toHaveBeenCalledWith(
      { attemptId: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("aispeakingfeedbacks")).toHaveBeenCalledWith(
      { studentId: 1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("aispeakingfeedbacks")).toHaveBeenCalledWith(
      { jobId: 1 },
      expect.objectContaining({ sparse: true, background: true })
    );
    expect(createIndexByCollection.get("exam_import_jobs")).toHaveBeenCalledWith(
      { createdBy: 1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("exam_import_jobs")).toHaveBeenCalledWith(
      { status: 1, updatedAt: 1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("exam_import_jobs")).toHaveBeenCalledWith(
      { updatedAt: 1 },
      expect.objectContaining({
        expireAfterSeconds: 30 * 24 * 3600,
        partialFilterExpression: { status: "failed" },
        background: true,
      })
    );
    expect(createIndexByCollection.get("exams")).toHaveBeenCalledWith(
      { purpose: 1, status: 1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("placementinvitations")).toHaveBeenCalledWith(
      { studentId: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { status: { $in: ["assigned", "in_progress"] } },
        background: true,
      })
    );
    expect(createIndexByCollection.get("placementresults")).toHaveBeenCalledWith(
      { attemptId: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("practiceplans")).toHaveBeenCalledWith(
      { userId: 1 },
      expect.objectContaining({
        unique: true,
        partialFilterExpression: { status: "active" },
        background: true,
      })
    );
    expect(createIndexByCollection.get("discussioncomments")).toHaveBeenCalledWith(
      { examId: 1, isPinned: -1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("discussionvotes")).toHaveBeenCalledWith(
      { commentId: 1, userId: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("courses")).toHaveBeenCalledWith(
      { slug: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("courseenrollments")).toHaveBeenCalledWith(
      { userId: 1, courseId: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("courselessonprogresses")).toHaveBeenCalledWith(
      { userId: 1, lessonId: 1 },
      expect.objectContaining({ unique: true, background: true })
    );
    expect(createIndexByCollection.get("discussioncomments")).toHaveBeenCalledWith(
      { courseLessonId: 1, rootId: 1, isPinned: -1, upvoteCount: -1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("inappnotifications")).toHaveBeenCalledWith(
      { userId: 1, isRead: 1, createdAt: -1 },
      expect.objectContaining({ background: true })
    );
    expect(createIndexByCollection.get("inappnotifications")).toHaveBeenCalledWith(
      { createdAt: 1 },
      expect.objectContaining({ expireAfterSeconds: 7_776_000, background: true })
    );
  });

  it("supports dry-run without calling createIndex", async () => {
    const createIndexSpy = vi.fn();

    vi.spyOn(mongoose.connection, "collection").mockImplementation((name: string) => {
      if (name === "lessonprogresses") {
        return {
          indexes: vi.fn().mockRejectedValue(new Error("ns not found")),
          createIndex: createIndexSpy,
        } as never;
      }
      return {
        indexes: vi.fn().mockResolvedValue([]),
        createIndex: createIndexSpy,
      } as never;
    });

    const result = await runEnsureUpgradeIndexes(true);

    expect(result.checked).toBe(UPGRADE_INDEX_SPECS.length);
    expect(result.created).toBe(UPGRADE_INDEX_SPECS.length);
    expect(result.skipped).toBe(0);
    expect(result.details.every((d) => d.action === "would_create")).toBe(true);
    expect(createIndexSpy).not.toHaveBeenCalled();
  });

  it("is idempotent and skips indexes that already exist with matching key, uniqueness, sparsity, and TTL", async () => {
    const createIndexSpy = vi.fn();

    vi.spyOn(mongoose.connection, "collection").mockImplementation((name: string) => {
      const matchingSpecs = UPGRADE_INDEX_SPECS.filter((s) => s.collection === name);
      return {
        indexes: vi.fn().mockResolvedValue([
          { name: "_id_", key: { _id: 1 } },
          ...matchingSpecs.map((s) => ({
            name: s.name,
            key: s.key,
            ...(s.options.unique ? { unique: true } : {}),
            ...(s.options.sparse ? { sparse: true } : {}),
            ...(s.options.partialFilterExpression
              ? { partialFilterExpression: s.options.partialFilterExpression }
              : {}),
            ...(s.options.expireAfterSeconds !== undefined
              ? { expireAfterSeconds: s.options.expireAfterSeconds }
              : {}),
          })),
        ]),
        createIndex: createIndexSpy,
      } as never;
    });

    const result = await runEnsureUpgradeIndexes(false);

    expect(result.checked).toBe(UPGRADE_INDEX_SPECS.length);
    expect(result.created).toBe(0);
    expect(result.skipped).toBe(UPGRADE_INDEX_SPECS.length);
    expect(createIndexSpy).not.toHaveBeenCalled();
  });

  it("aborts unique index creation when duplicate pre-check finds duplicates", async () => {
    const createIndexSpy = vi.fn();

    vi.spyOn(mongoose.connection, "collection").mockImplementation((name: string) => {
      return {
        indexes: vi.fn().mockResolvedValue([]),
        aggregate: vi.fn().mockReturnValue({
          toArray: vi.fn().mockResolvedValue(
            name === "speakingrecordings" ? [{ _id: { attemptId: "a" }, count: 2 }] : []
          ),
        }),
        createIndex: createIndexSpy,
      } as never;
    });

    await expect(runEnsureUpgradeIndexes(false)).rejects.toThrow(/trùng lặp/);
    expect(createIndexSpy).not.toHaveBeenCalledWith(
      { attemptId: 1, questionId: 1, isSelected: 1 },
      expect.anything()
    );
  });
});
