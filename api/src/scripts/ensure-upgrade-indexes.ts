import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { connectDB, disconnectDB } from "../config/database.js";

export interface UpgradeIndexSpec {
  collection: string;
  name: string;
  key: Record<string, 1 | -1>;
  options: {
    unique?: boolean;
    sparse?: boolean;
    partialFilterExpression?: Record<string, unknown>;
    expireAfterSeconds?: number;
    background?: boolean;
  };
}

export const UPGRADE_INDEX_SPECS: UpgradeIndexSpec[] = [
  {
    collection: "ai_jobs",
    name: "status_1_runAfter_1",
    key: { status: 1, runAfter: 1 },
    options: { background: true },
  },
  {
    collection: "ai_jobs",
    name: "idempotencyKey_1",
    key: { idempotencyKey: 1 },
    options: {
      unique: true,
      partialFilterExpression: { status: { $in: ["queued", "running"] } },
      background: true,
    },
  },
  {
    collection: "ai_jobs",
    name: "targetRef.id_1_type_1_createdAt_-1",
    key: { "targetRef.id": 1, type: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "ai_jobs",
    name: "createdAt_1",
    key: { createdAt: 1 },
    options: {
      expireAfterSeconds: 180 * 24 * 60 * 60,
      partialFilterExpression: { status: { $in: ["succeeded", "failed", "cancelled"] } },
      background: true,
    },
  },
  {
    collection: "ai_usage_logs",
    name: "createdAt_-1",
    key: { createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "ai_usage_logs",
    name: "userId_1_createdAt_-1",
    key: { userId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "ai_usage_logs",
    name: "feature_1_createdAt_-1",
    key: { feature: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "ai_quota_counters",
    name: "userId_1_feature_1_periodKey_1",
    key: { userId: 1, feature: 1, periodKey: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "gradingclaims",
    name: "attemptId_1_kind_1",
    key: { attemptId: 1, kind: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "gradingclaims",
    name: "expiresAt_1",
    key: { expiresAt: 1 },
    options: { expireAfterSeconds: 0, background: true },
  },
  {
    collection: "gradingclaims",
    name: "teacherId_1_kind_1",
    key: { teacherId: 1, kind: 1 },
    options: { background: true },
  },
  {
    collection: "lessonprogresses",
    name: "attemptId_1",
    key: { attemptId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "lessonprogresses",
    name: "studentId_1_updatedAt_-1",
    key: { studentId: 1, updatedAt: -1 },
    options: { background: true },
  },
  {
    collection: "exams",
    name: "richMediaIds_1",
    key: { richMediaIds: 1 },
    options: { background: true },
  },
  {
    collection: "exams",
    name: "kind_1_status_1_topicTags_1",
    key: { kind: 1, status: 1, topicTags: 1 },
    options: { background: true },
  },
  {
    collection: "exams",
    name: "kind_1_status_1_stats.submittedAttemptCount_-1",
    key: { kind: 1, status: 1, "stats.submittedAttemptCount": -1 },
    options: { background: true },
  },
  {
    collection: "exams",
    name: "curriculum.collectionName_1_curriculum.orderIndex_1",
    key: { "curriculum.collectionName": 1, "curriculum.orderIndex": 1 },
    options: { background: true },
  },
  {
    collection: "dictionarylexicons",
    name: "dir_1_key_1",
    key: { dir: 1, key: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "dictionarylexicons",
    name: "dir_1_forms_1",
    key: { dir: 1, forms: 1 },
    options: { background: true },
  },
  {
    collection: "dictionarycaches",
    name: "dir_1_key_1_kind_1_contextHash_1",
    key: { dir: 1, key: 1, kind: 1, contextHash: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "dictionarycaches",
    name: "expiresAt_1",
    key: { expiresAt: 1 },
    options: { expireAfterSeconds: 0, background: true },
  },
  {
    collection: "uservocabularies",
    name: "userId_1_key_1",
    key: { userId: 1, key: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "uservocabularies",
    name: "userId_1_archivedAt_1_srs.nextReviewAt_1",
    key: { userId: 1, archivedAt: 1, "srs.nextReviewAt": 1 },
    options: { background: true },
  },
  {
    collection: "uservocabularies",
    name: "userId_1_status_1",
    key: { userId: 1, status: 1 },
    options: { background: true },
  },
  {
    collection: "uservocabularies",
    name: "userId_1_tags_1",
    key: { userId: 1, tags: 1 },
    options: { background: true },
  },
  {
    collection: "uservocabularies",
    name: "userId_1_createdAt_-1",
    key: { userId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "uservocabularies",
    name: "audioMediaId_1",
    key: { audioMediaId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "uservocabularies",
    name: "imageMediaId_1",
    key: { imageMediaId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "vocabularyreviewlogs",
    name: "userId_1_clientReviewId_1",
    key: { userId: 1, clientReviewId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "vocabularyreviewlogs",
    name: "userId_1_reviewedAt_-1",
    key: { userId: 1, reviewedAt: -1 },
    options: { background: true },
  },
  {
    collection: "vocabularyreviewlogs",
    name: "reviewedAt_1",
    key: { reviewedAt: 1 },
    options: { expireAfterSeconds: 365 * 86400, background: true },
  },
  {
    collection: "writingrevisions",
    name: "attemptId_1_task_1",
    key: { attemptId: 1, task: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "writingrevisions",
    name: "studentId_1_attemptId_1",
    key: { studentId: 1, attemptId: 1 },
    options: { background: true },
  },
  {
    collection: "aiwritingfeedbacks",
    name: "attemptId_1",
    key: { attemptId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "aiwritingfeedbacks",
    name: "studentId_1_createdAt_-1",
    key: { studentId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "aiwritingfeedbacks",
    name: "jobId_1",
    key: { jobId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "aispeakingfeedbacks",
    name: "attemptId_1",
    key: { attemptId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "aispeakingfeedbacks",
    name: "studentId_1_createdAt_-1",
    key: { studentId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "aispeakingfeedbacks",
    name: "jobId_1",
    key: { jobId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "speakingrecordings",
    name: "attemptId_1_questionId_1_take_-1",
    key: { attemptId: 1, questionId: 1, take: -1 },
    options: { background: true },
  },
  {
    collection: "speakingrecordings",
    name: "attemptId_1_questionId_1_isSelected_1",
    key: { attemptId: 1, questionId: 1, isSelected: 1 },
    options: {
      unique: true,
      partialFilterExpression: { isSelected: true },
      background: true,
    },
  },
  {
    collection: "speakingrecordings",
    name: "status_1_createdAt_1",
    key: { status: 1, createdAt: 1 },
    options: { background: true },
  },
  {
    collection: "speakingevaluations",
    name: "attemptId_1",
    key: { attemptId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { attemptId: { $exists: true } },
      background: true,
    },
  },
  {
    collection: "exam_import_jobs",
    name: "createdBy_1_createdAt_-1",
    key: { createdBy: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "exam_import_jobs",
    name: "status_1_updatedAt_1",
    key: { status: 1, updatedAt: 1 },
    options: { background: true },
  },
  {
    collection: "exam_import_jobs",
    name: "updatedAt_1",
    key: { updatedAt: 1 },
    options: {
      expireAfterSeconds: 30 * 24 * 3600,
      partialFilterExpression: { status: "failed" },
      background: true,
    },
  },
  {
    collection: "exams",
    name: "purpose_1_status_1_createdAt_-1",
    key: { purpose: 1, status: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "placementinvitations",
    name: "studentId_1_status_1",
    key: { studentId: 1, status: 1 },
    options: { background: true },
  },
  {
    collection: "placementinvitations",
    name: "unique_active_placement_invitation_per_student",
    key: { studentId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { status: { $in: ["assigned", "in_progress"] } },
      background: true,
    },
  },
  {
    collection: "placementinvitations",
    name: "examId_1_status_1_createdAt_-1",
    key: { examId: 1, status: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "placementinvitations",
    name: "assignedBy_1_createdAt_-1",
    key: { assignedBy: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "placementinvitations",
    name: "attemptId_1",
    key: { attemptId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "placementresults",
    name: "attemptId_1",
    key: { attemptId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "placementresults",
    name: "userId_1_createdAt_-1",
    key: { userId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "practiceplans",
    name: "unique_active_practice_plan_per_user",
    key: { userId: 1 },
    options: {
      unique: true,
      partialFilterExpression: { status: "active" },
      background: true,
    },
  },
  {
    collection: "practiceplans",
    name: "userId_1_createdAt_-1",
    key: { userId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "examId_1_rootId_1_isPinned_-1_upvoteCount_-1_createdAt_-1",
    key: { examId: 1, rootId: 1, isPinned: -1, upvoteCount: -1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "examId_1_isPinned_-1_createdAt_-1",
    key: { examId: 1, isPinned: -1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "examId_1_upvoteCount_-1",
    key: { examId: 1, upvoteCount: -1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "rootId_1_createdAt_1",
    key: { rootId: 1, createdAt: 1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "authorId_1_createdAt_-1",
    key: { authorId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "examId_1_status_1_replyCount_1",
    key: { examId: 1, status: 1, replyCount: 1 },
    options: { background: true },
  },
  {
    collection: "discussionvotes",
    name: "commentId_1_userId_1",
    key: { commentId: 1, userId: 1 },
    options: { unique: true, background: true },
  },
  // Phase 10: Billing, SePay VietQR, Pro Subscriptions & Teacher Grading Requests
  {
    collection: "users",
    name: "googleSub_1",
    key: { googleSub: 1 },
    options: { unique: true, sparse: true, background: true },
  },
  {
    collection: "billingplans",
    name: "code_1",
    key: { code: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "billingplans",
    name: "isActive_1_sortOrder_1",
    key: { isActive: 1, sortOrder: 1 },
    options: { background: true },
  },
  {
    collection: "paymentorders",
    name: "orderCode_1",
    key: { orderCode: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "paymentorders",
    name: "bankInfo.transferContent_1",
    key: { "bankInfo.transferContent": 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "paymentorders",
    name: "userId_1_createdAt_-1",
    key: { userId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "paymentorders",
    name: "status_1_expiresAt_1",
    key: { status: 1, expiresAt: 1 },
    options: { background: true },
  },
  {
    collection: "paymentwebhookevents",
    name: "provider_1_eventId_1",
    key: { provider: 1, eventId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "paymentwebhookevents",
    name: "receivedAt_-1",
    key: { receivedAt: -1 },
    options: { background: true },
  },
  {
    collection: "paymentwebhookevents",
    name: "orderCode_1",
    key: { orderCode: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "sepayreconcilecursors",
    name: "key_1",
    key: { key: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "sepayreconciledtxns",
    name: "apiTxnId_1",
    key: { apiTxnId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "sepayreconciledtxns",
    name: "processedAt_-1",
    key: { processedAt: -1 },
    options: { background: true },
  },
  {
    collection: "subscriptions",
    name: "userId_1",
    key: { userId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "subscriptions",
    name: "status_1_endAt_1",
    key: { status: 1, endAt: 1 },
    options: { background: true },
  },
  {
    collection: "teachergradingrequests",
    name: "attemptId_1_skill_1",
    key: { attemptId: 1, skill: 1 },
    options: {
      unique: true,
      partialFilterExpression: {
        status: { $in: ["pending_assignment", "queued", "assigned"] },
      },
      background: true,
    },
  },
  {
    collection: "teachergradingrequests",
    name: "status_1_skill_1_createdAt_1",
    key: { status: 1, skill: 1, createdAt: 1 },
    options: { background: true },
  },
  {
    collection: "teachergradingrequests",
    name: "studentId_1_createdAt_-1",
    key: { studentId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "teachergradingrequests",
    name: "attemptId_1_createdAt_-1",
    key: { attemptId: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "teachergradingrequests",
    name: "orderId_1",
    key: { orderId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "users",
    name: "teacherProfile.mode_1_role_1",
    key: { "teacherProfile.mode": 1, role: 1 },
    options: { background: true },
  },
  {
    collection: "users",
    name: "teacherProfile.assignedClassIds_1",
    key: { "teacherProfile.assignedClassIds": 1 },
    options: { background: true },
  },
  // Phase 11: Course LMS, Course Discussions & In-App Notifications
  {
    collection: "courses",
    name: "richMediaIds_1",
    key: { richMediaIds: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "courselessons",
    name: "richMediaIds_1",
    key: { richMediaIds: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "courses",
    name: "slug_1",
    key: { slug: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "courses",
    name: "status_1_sortOrder_1_createdAt_-1",
    key: { status: 1, sortOrder: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "courses",
    name: "createdBy_1_status_1",
    key: { createdBy: 1, status: 1 },
    options: { background: true },
  },
  {
    collection: "courses",
    name: "coverMediaId_1",
    key: { coverMediaId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "coursechapters",
    name: "courseId_1_order_1",
    key: { courseId: 1, order: 1 },
    options: { background: true },
  },
  {
    collection: "courselessons",
    name: "courseId_1_chapterId_1_order_1",
    key: { courseId: 1, chapterId: 1, order: 1 },
    options: { background: true },
  },
  {
    collection: "courselessons",
    name: "documents.mediaId_1",
    key: { "documents.mediaId": 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "courselessons",
    name: "practiceExamId_1",
    key: { practiceExamId: 1 },
    options: { sparse: true, background: true },
  },
  {
    collection: "courseenrollments",
    name: "userId_1_courseId_1",
    key: { userId: 1, courseId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "courseenrollments",
    name: "courseId_1_status_1_enrolledAt_-1",
    key: { courseId: 1, status: 1, enrolledAt: -1 },
    options: { background: true },
  },
  {
    collection: "courseenrollments",
    name: "userId_1_status_1",
    key: { userId: 1, status: 1 },
    options: { background: true },
  },
  {
    collection: "courselessonprogresses",
    name: "userId_1_lessonId_1",
    key: { userId: 1, lessonId: 1 },
    options: { unique: true, background: true },
  },
  {
    collection: "courselessonprogresses",
    name: "userId_1_courseId_1",
    key: { userId: 1, courseId: 1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "courseLessonId_1_rootId_1_isPinned_-1_upvoteCount_-1_createdAt_-1",
    key: { courseLessonId: 1, rootId: 1, isPinned: -1, upvoteCount: -1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "courseLessonId_1_isPinned_-1_createdAt_-1",
    key: { courseLessonId: 1, isPinned: -1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "discussioncomments",
    name: "courseLessonId_1_status_1_replyCount_1",
    key: { courseLessonId: 1, status: 1, replyCount: 1 },
    options: { background: true },
  },
  {
    collection: "inappnotifications",
    name: "userId_1_isRead_1_createdAt_-1",
    key: { userId: 1, isRead: 1, createdAt: -1 },
    options: { background: true },
  },
  {
    collection: "inappnotifications",
    name: "createdAt_1",
    key: { createdAt: 1 },
    options: { expireAfterSeconds: 7_776_000, background: true },
  },
];

export interface EnsureUpgradeIndexesResult {
  checked: number;
  created: number;
  skipped: number;
  details: Array<{
    collection: string;
    name: string;
    action: "created" | "would_create" | "skipped";
  }>;
}

interface ExistingIndexDoc {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown>;
  expireAfterSeconds?: number;
}

function sameKeySpec(
  existingKey: Record<string, unknown> | undefined,
  targetKey: Record<string, 1 | -1>
): boolean {
  if (!existingKey) return false;
  const existingEntries = Object.entries(existingKey);
  const targetEntries = Object.entries(targetKey);
  if (existingEntries.length !== targetEntries.length) return false;
  return existingEntries.every(
    ([k, v], index) => k === targetEntries[index][0] && v === targetEntries[index][1]
  );
}

async function assertNoDuplicateKeys(
  col: ReturnType<typeof mongoose.connection.collection>,
  spec: UpgradeIndexSpec
): Promise<void> {
  if (!spec.options.unique || typeof col.aggregate !== "function") {
    return;
  }
  const matchFilter: Record<string, unknown> = spec.options.partialFilterExpression
    ? { ...spec.options.partialFilterExpression }
    : spec.options.sparse
      ? Object.fromEntries(
          Object.keys(spec.key).map((k) => [k, { $ne: null }])
        )
      : {};
  const groupId = Object.fromEntries(
    Object.keys(spec.key).map((key, index) => [`field${index}`, `$${key}`])
  );
  const pipeline: Record<string, unknown>[] = [];
  if (Object.keys(matchFilter).length > 0) {
    pipeline.push({ $match: matchFilter });
  }
  pipeline.push(
    { $group: { _id: groupId, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 }
  );
  const dupes = await col.aggregate(pipeline).toArray();
  if (dupes.length > 0) {
    throw new Error(
      `[ensure-upgrade-indexes] Phát hiện dữ liệu trùng lặp cho unique index ${spec.collection}.${spec.name}`
    );
  }
}

export async function runEnsureUpgradeIndexes(
  dryRun = false
): Promise<EnsureUpgradeIndexesResult> {
  console.log(`[ensure-upgrade-indexes] Bắt đầu đồng bộ index (dryRun=${dryRun})...`);

  const existingByCollection = new Map<string, ExistingIndexDoc[]>();
  const details: EnsureUpgradeIndexesResult["details"] = [];
  let created = 0;
  let skipped = 0;

  for (const spec of UPGRADE_INDEX_SPECS) {
    const col = mongoose.connection.collection(spec.collection);

    if (!existingByCollection.has(spec.collection)) {
      const indexes = await col
        .indexes()
        .catch(() => [] as ExistingIndexDoc[]);
      existingByCollection.set(spec.collection, indexes as ExistingIndexDoc[]);
    }

    const existing = existingByCollection.get(spec.collection) ?? [];
    const alreadyExists = existing.some(
      (idx) =>
        sameKeySpec(idx.key, spec.key) &&
        Boolean(idx.unique) === Boolean(spec.options.unique) &&
        Boolean(idx.sparse) === Boolean(spec.options.sparse) &&
        JSON.stringify(idx.partialFilterExpression ?? null) ===
          JSON.stringify(spec.options.partialFilterExpression ?? null) &&
        idx.expireAfterSeconds === spec.options.expireAfterSeconds
    );

    if (alreadyExists) {
      skipped += 1;
      details.push({
        collection: spec.collection,
        name: spec.name,
        action: "skipped",
      });
      continue;
    }

    if (!dryRun) {
      await assertNoDuplicateKeys(col, spec);
      await col.createIndex(spec.key, { ...spec.options, name: spec.name });
      details.push({
        collection: spec.collection,
        name: spec.name,
        action: "created",
      });
    } else {
      details.push({
        collection: spec.collection,
        name: spec.name,
        action: "would_create",
      });
    }
    created += 1;
  }

  console.log(
    `[ensure-upgrade-indexes] Hoàn tất: ${created} ${dryRun ? "sẽ tạo" : "đã tạo"}, ${skipped} bỏ qua (tổng: ${UPGRADE_INDEX_SPECS.length}).`
  );

  return {
    checked: UPGRADE_INDEX_SPECS.length,
    created,
    skipped,
    details,
  };
}

async function main(): Promise<void> {
  const isDryRun =
    process.argv.includes("--dry-run") ||
    process.argv.includes("--dryRun") ||
    process.env.npm_config_dry_run === "true";

  await connectDB();
  try {
    await runEnsureUpgradeIndexes(isDryRun);
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[ensure-upgrade-indexes] Thất bại:", error);
    process.exit(1);
  });
}
