import mongoose, { type Types } from "mongoose";
import { AttemptModel } from "../attempts/attempt.model.js";
import { resolveHiddenAssignmentIdSetFromAttempts } from "../attempts/attempt-visibility.util.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { ExamModel, type RichDocValue } from "../exams/exam.model.js";
import { resolveMediaUrlsByIds } from "../media/media.service.js";
import { UserModel, type TeacherMode, type UserRole } from "../users/user.model.js";
import {
  DiscussionCommentModel,
  type DiscussionCommentStatus,
  type IDiscussionComment,
} from "./discussion-comment.model.js";
import { DiscussionVoteModel } from "./discussion-vote.model.js";
import type {
  CreateDiscussionBody,
  GetRepliesQuery,
  ListDiscussionsQuery,
  ListUnansweredQuery,
  UpdateDiscussionBody,
} from "./discussion.validation.js";

const EDIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_PINNED_PER_EXAM = 3;
const UNANSWERED_AGE_MS = 2 * 60 * 60 * 1000;

export const BANNED_DISCUSSION_TERMS = [
  "địt",
  "đụ",
  "cặc",
  "lồn",
  "buồi",
  "đéo",
  "vãi lồn",
  "fuck",
  "shit",
  "bitch",
  "asshole",
  "motherfucker",
] as const;

function containsBannedWord(text: string): boolean {
  // Check exact token match across whitespace/punctuation boundaries
  const normalized = text.toLowerCase();
  for (const term of BANNED_DISCUSSION_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(
      `(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`,
      "u"
    );
    if (rx.test(normalized)) {
      return true;
    }
  }
  return false;
}

export interface DiscussionActor {
  id: string;
  role: string;
  teacherMode?: TeacherMode;
}

export interface CommentAuthorDto {
  id: string;
  fullName: string;
  role: UserRole;
  avatarUrl: string | null;
}

export interface CommentDto {
  id: string;
  examId: string;
  rootId: string | null;
  replyToUserId?: string | null;
  replyToName?: string | null;
  author: CommentAuthorDto;
  body: string;
  bodyDoc?: RichDocValue;
  questionNumber?: number;
  isSpoiler: boolean;
  upvoteCount: number;
  upvotedByMe: boolean;
  replyCount: number;
  reportCount: number;
  isPinned: boolean;
  status: DiscussionCommentStatus;
  moderationReason?: string;
  createdAt: Date;
  editedAt?: Date;
  replies?: CommentDto[];
  canEdit: boolean;
  canDelete: boolean;
  canModerate: boolean;
}

function isStaffFull(actor: DiscussionActor): boolean {
  return (
    actor.role === "admin" ||
    (actor.role === "teacher" && actor.teacherMode !== "grader")
  );
}

function isGrader(actor: DiscussionActor): boolean {
  return actor.role === "teacher" && actor.teacherMode === "grader";
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: number }).code === 11000
  );
}

function decodeCursorOffset(cursor?: string): number {
  if (!cursor) return 0;
  const n = Number(cursor);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

async function assertExamSupportsDiscussion(examId: string): Promise<{
  _id: Types.ObjectId;
  kind: string;
  discussionEnabled?: boolean;
}> {
  const exam = await ExamModel.findById(examId)
    .select("_id kind discussionEnabled")
    .lean();
  if (!exam || exam.kind !== "practice" || exam.discussionEnabled === false) {
    throw new NotFoundError("Đề thi này không hỗ trợ thảo luận.");
  }
  return exam as unknown as {
    _id: Types.ObjectId;
    kind: string;
    discussionEnabled?: boolean;
  };
}

async function checkStudentDiscussionUnlocked(
  examObjId: Types.ObjectId,
  actor: DiscussionActor
): Promise<{ unlocked: true } | { unlocked: false; totalCount: number }> {
  if (actor.role !== "student") return { unlocked: true };

  const attempts = (await AttemptModel.find({
    examId: examObjId,
    studentId: new mongoose.Types.ObjectId(actor.id),
    status: { $in: ["submitted", "expired"] },
  })
    .select("assignmentId")
    .lean()) as unknown as Array<{ assignmentId?: Types.ObjectId | null }>;

  const hiddenIds = await resolveHiddenAssignmentIdSetFromAttempts(attempts);
  const hasUnlockedAttempt = attempts.some(
    (att) => !att.assignmentId || !hiddenIds.has(att.assignmentId.toString())
  );

  if (hasUnlockedAttempt) {
    return { unlocked: true };
  }

  const totalCount = await DiscussionCommentModel.countDocuments({
    examId: examObjId,
    rootId: null,
    $or: [
      { status: "visible" },
      { status: "deleted", replyCount: { $gt: 0 } },
    ],
  });
  return { unlocked: false, totalCount };
}

async function assertStudentDiscussionUnlocked(
  examObjId: Types.ObjectId,
  actor: DiscussionActor
): Promise<void> {
  const lockStatus = await checkStudentDiscussionUnlocked(examObjId, actor);
  if (!lockStatus.unlocked) {
    throw new ForbiddenError(
      "DISCUSSION_LOCKED",
      `Nộp bài (và được công bố kết quả) để xem ${lockStatus.totalCount} thảo luận.`,
      { locked: true, totalCount: lockStatus.totalCount }
    );
  }
}

type LeanUserSummary = {
  _id: Types.ObjectId;
  fullName?: string;
  role?: UserRole;
  avatarMediaId?: Types.ObjectId;
};

async function buildAuthorMap(
  userIds: Array<Types.ObjectId | string | undefined | null>
): Promise<Map<string, { fullName: string; role: UserRole; avatarUrl: string | null }>> {
  const uniqueIds = [
    ...new Set(
      userIds
        .filter((id): id is Types.ObjectId | string => Boolean(id))
        .map((id) => id.toString())
    ),
  ];
  if (uniqueIds.length === 0) return new Map();

  const users = (await UserModel.find({
    _id: { $in: uniqueIds.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("_id fullName role avatarMediaId")
    .lean()) as unknown as LeanUserSummary[];

  const map = new Map<
    string,
    { fullName: string; role: UserRole; avatarUrl: string | null }
  >();
  const mediaIds = users
    .map((u) => (u.avatarMediaId ? u.avatarMediaId.toString() : ""))
    .filter((id) => /^[0-9a-fA-F]{24}$/.test(id));
  const urlMap =
    mediaIds.length > 0
      ? await resolveMediaUrlsByIds(mediaIds).catch(() => new Map<string, string>())
      : new Map<string, string>();

  for (const u of users) {
    const mediaId = u.avatarMediaId ? u.avatarMediaId.toString() : "";
    map.set(u._id.toString(), {
      fullName: u.fullName?.trim() || "Tài khoản đã xóa",
      role: u.role ?? "student",
      avatarUrl: mediaId ? (urlMap.get(mediaId) ?? null) : null,
    });
  }
  return map;
}

async function buildUpvotedSet(
  commentIds: Types.ObjectId[],
  actorId: string
): Promise<Set<string>> {
  if (commentIds.length === 0) return new Set();
  const votes = await DiscussionVoteModel.find({
    commentId: { $in: commentIds },
    userId: new mongoose.Types.ObjectId(actorId),
  })
    .select("commentId")
    .lean();
  return new Set(votes.map((v) => v.commentId.toString()));
}

function serializeComment(
  doc: Pick<
    IDiscussionComment,
    | "_id"
    | "examId"
    | "rootId"
    | "replyToUserId"
    | "authorId"
    | "authorRole"
    | "body"
    | "bodyDoc"
    | "questionNumber"
    | "isSpoiler"
    | "upvoteCount"
    | "replyCount"
    | "reportCount"
    | "isPinned"
    | "status"
    | "moderation"
    | "createdAt"
    | "editedAt"
  >,
  actor: DiscussionActor,
  authorMap: Map<string, { fullName: string; role: UserRole; avatarUrl: string | null }>,
  upvotedSet: Set<string>,
  replies?: CommentDto[]
): CommentDto {
  const staff = isStaffFull(actor);
  const authorIdStr = doc.authorId.toString();
  const authorInfo = authorMap.get(authorIdStr);
  const replyToIdStr = doc.replyToUserId ? doc.replyToUserId.toString() : null;
  const replyToInfo = replyToIdStr ? authorMap.get(replyToIdStr) : undefined;

  const isAuthor = authorIdStr === actor.id;
  const withinEditWindow =
    Date.now() - new Date(doc.createdAt).getTime() <= EDIT_WINDOW_MS;
  const isDeleted = doc.status === "deleted";
  const isHidden = doc.status === "hidden";

  const body = isDeleted
    ? "Bình luận đã bị xóa"
    : isHidden && !staff
      ? "Bình luận đã bị ẩn bởi giáo viên."
      : doc.body;

  const includeBodyDoc = Boolean(doc.bodyDoc && !isDeleted && (!isHidden || staff));

  return {
    id: doc._id.toString(),
    examId: doc.examId.toString(),
    rootId: doc.rootId ? doc.rootId.toString() : null,
    ...(replyToIdStr
      ? {
          replyToUserId: replyToIdStr,
          replyToName: replyToInfo?.fullName ?? "Tài khoản đã xóa",
        }
      : {}),
    author: {
      id: authorIdStr,
      fullName: authorInfo?.fullName ?? "Tài khoản đã xóa",
      role: authorInfo?.role ?? doc.authorRole,
      avatarUrl: authorInfo?.avatarUrl ?? null,
    },
    body,
    ...(includeBodyDoc ? { bodyDoc: doc.bodyDoc } : {}),
    ...(doc.questionNumber !== undefined
      ? { questionNumber: doc.questionNumber }
      : {}),
    isSpoiler: Boolean(doc.isSpoiler),
    upvoteCount: doc.upvoteCount ?? 0,
    upvotedByMe: upvotedSet.has(doc._id.toString()),
    replyCount: doc.replyCount ?? 0,
    reportCount: doc.reportCount ?? 0,
    isPinned: Boolean(doc.isPinned),
    status: doc.status,
    ...(isHidden && staff && doc.moderation?.reason
      ? { moderationReason: doc.moderation.reason }
      : {}),
    createdAt: doc.createdAt,
    ...(doc.editedAt ? { editedAt: doc.editedAt } : {}),
    ...(replies !== undefined ? { replies } : {}),
    canEdit: !isDeleted && (staff || (isAuthor && withinEditWindow)),
    canDelete: !isDeleted && (staff || isAuthor),
    canModerate: staff,
  };
}

export async function listDiscussions(
  query: ListDiscussionsQuery,
  actor: DiscussionActor
) {
  const exam = await assertExamSupportsDiscussion(query.examId);
  const lockStatus = await checkStudentDiscussionUnlocked(exam._id, actor);
  if (!lockStatus.unlocked) {
    if (query.lockedPreview) {
      return {
        locked: true,
        totalCount: lockStatus.totalCount,
        pinned: [],
        items: [],
        nextCursor: null,
      };
    }
    throw new ForbiddenError(
      "DISCUSSION_LOCKED",
      `Nộp bài (và được công bố kết quả) để xem ${lockStatus.totalCount} thảo luận.`,
      { locked: true, totalCount: lockStatus.totalCount }
    );
  }

  const staff = isStaffFull(actor);
  const activeStatuses: DiscussionCommentStatus[] = staff
    ? ["visible", "hidden"]
    : ["visible"];
  const rootVisibilityFilter = {
    $or: [
      { status: { $in: activeStatuses } },
      { status: "deleted" as const, replyCount: { $gt: 0 } },
    ],
  };

  const limit = query.limit ?? 20;
  const offset = decodeCursorOffset(query.cursor);

  const sortOrder: Record<string, 1 | -1> =
    query.sort === "new"
      ? { createdAt: -1, _id: -1 }
      : { upvoteCount: -1, createdAt: -1, _id: -1 };

  const [pinnedDocs, rootDocs, totalCount] = await Promise.all([
    DiscussionCommentModel.find({
      examId: exam._id,
      rootId: null,
      isPinned: true,
      status: "visible",
    })
      .sort({ pinnedAt: -1, createdAt: -1 })
      .limit(MAX_PINNED_PER_EXAM)
      .lean(),
    DiscussionCommentModel.find({
      examId: exam._id,
      rootId: null,
      isPinned: false,
      ...rootVisibilityFilter,
    })
      .sort(sortOrder)
      .skip(offset)
      .limit(limit + 1)
      .lean(),
    DiscussionCommentModel.countDocuments({
      examId: exam._id,
      rootId: null,
      ...rootVisibilityFilter,
    }),
  ]);

  const hasMore = rootDocs.length > limit;
  const pageRoots = hasMore ? rootDocs.slice(0, limit) : rootDocs;
  const nextCursor = hasMore ? String(offset + limit) : null;

  const allRoots = [...pinnedDocs, ...pageRoots];
  const rootIds = allRoots.map((r) => r._id);

  // Fetch latest 3 replies for each root
  const repliesDocs =
    rootIds.length > 0
      ? await DiscussionCommentModel.find({
          rootId: { $in: rootIds },
          status: { $in: staff ? ["visible", "hidden"] : ["visible"] },
        })
          .sort({ createdAt: -1 })
          .lean()
      : [];

  const repliesByRoot = new Map<string, typeof repliesDocs>();
  for (const r of repliesDocs) {
    const k = r.rootId!.toString();
    const arr = repliesByRoot.get(k) ?? [];
    if (arr.length < 3) {
      arr.push(r);
      repliesByRoot.set(k, arr);
    }
  }
  for (const arr of repliesByRoot.values()) {
    arr.reverse();
  }

  const allShownDocs = [
    ...allRoots,
    ...Array.from(repliesByRoot.values()).flat(),
  ];
  const userIds = allShownDocs.flatMap((d) => [d.authorId, d.replyToUserId]);
  const commentIds = allShownDocs.map((d) => d._id);

  const [authorMap, upvotedSet] = await Promise.all([
    buildAuthorMap(userIds),
    buildUpvotedSet(commentIds, actor.id),
  ]);

  const mapWithReplies = (root: (typeof allRoots)[number]): CommentDto => {
    const rawReplies = repliesByRoot.get(root._id.toString()) ?? [];
    const serializedReplies = rawReplies.map((rep) =>
      serializeComment(rep, actor, authorMap, upvotedSet)
    );
    return serializeComment(root, actor, authorMap, upvotedSet, serializedReplies);
  };

  return {
    locked: false,
    totalCount,
    pinned: pinnedDocs.map(mapWithReplies),
    items: pageRoots.map(mapWithReplies),
    nextCursor,
  };
}

export async function getReplies(
  commentId: string,
  query: GetRepliesQuery,
  actor: DiscussionActor
) {
  const root = await DiscussionCommentModel.findById(commentId).lean();
  if (!root || root.rootId !== null) {
    throw new NotFoundError("Không tìm thấy bình luận gốc.");
  }

  const exam = await assertExamSupportsDiscussion(root.examId.toString());
  await assertStudentDiscussionUnlocked(exam._id, actor);

  const staff = isStaffFull(actor);
  const limit = query.limit ?? 20;
  const offset = decodeCursorOffset(query.cursor);

  const replies = await DiscussionCommentModel.find({
    rootId: root._id,
    status: { $in: staff ? ["visible", "hidden"] : ["visible"] },
  })
    .sort({ createdAt: 1, _id: 1 })
    .skip(offset)
    .limit(limit + 1)
    .lean();

  const hasMore = replies.length > limit;
  const pageReplies = hasMore ? replies.slice(0, limit) : replies;
  const nextCursor = hasMore ? String(offset + limit) : null;

  const [authorMap, upvotedSet] = await Promise.all([
    buildAuthorMap(pageReplies.flatMap((r) => [r.authorId, r.replyToUserId])),
    buildUpvotedSet(
      pageReplies.map((r) => r._id),
      actor.id
    ),
  ]);

  return {
    items: pageReplies.map((r) =>
      serializeComment(r, actor, authorMap, upvotedSet)
    ),
    nextCursor,
  };
}

export async function createComment(
  input: CreateDiscussionBody,
  actor: DiscussionActor
): Promise<CommentDto> {
  const exam = await assertExamSupportsDiscussion(input.examId);
  await assertStudentDiscussionUnlocked(exam._id, actor);

  const staff = isStaffFull(actor);
  const grader = isGrader(actor);

  if (grader && !input.rootId) {
    throw new ForbiddenError(
      "TEACHER_MODE_FORBIDDEN",
      "Giáo viên chuyên chấm bài chỉ có quyền trả lời thảo luận."
    );
  }

  if (input.bodyDoc !== undefined && input.bodyDoc !== null) {
    if (grader) {
      throw new ForbiddenError(
        "TEACHER_MODE_FORBIDDEN",
        "Giáo viên chuyên chấm bài không có quyền sử dụng nội dung định dạng nâng cao."
      );
    }
    if (!staff) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Chỉ giáo viên và quản trị viên mới có quyền đăng nội dung định dạng."
      );
    }
  }

  if (containsBannedWord(input.body)) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Nội dung bình luận chứa từ ngữ không phù hợp."
    );
  }

  let actualRootId: Types.ObjectId | null = null;
  let actualReplyToUserId: Types.ObjectId | undefined = input.replyToUserId
    ? new mongoose.Types.ObjectId(input.replyToUserId)
    : undefined;

  if (input.rootId) {
    const parent = await DiscussionCommentModel.findById(input.rootId).lean();
    if (
      !parent ||
      parent.examId.toString() !== exam._id.toString() ||
      parent.status !== "visible"
    ) {
      throw new NotFoundError("Không tìm thấy bình luận gốc để trả lời.");
    }
    actualRootId = parent.rootId ?? parent._id;
    if (!actualReplyToUserId) {
      actualReplyToUserId = parent.authorId;
    }
  }

  const created = await DiscussionCommentModel.create({
    examId: exam._id,
    rootId: actualRootId,
    ...(actualReplyToUserId ? { replyToUserId: actualReplyToUserId } : {}),
    authorId: new mongoose.Types.ObjectId(actor.id),
    authorRole: actor.role as UserRole,
    body: input.body,
    ...(staff && input.bodyDoc ? { bodyDoc: input.bodyDoc } : {}),
    ...(input.questionNumber !== undefined && input.questionNumber !== null
      ? { questionNumber: input.questionNumber }
      : {}),
    isSpoiler: Boolean(input.isSpoiler),
    status: "visible",
  });

  if (actualRootId) {
    await DiscussionCommentModel.updateOne(
      { _id: actualRootId },
      { $inc: { replyCount: 1 } }
    );
  }

  const authorMap = await buildAuthorMap([
    created.authorId,
    created.replyToUserId,
  ]);
  return serializeComment(created, actor, authorMap, new Set());
}

export async function updateComment(
  commentId: string,
  input: UpdateDiscussionBody,
  actor: DiscussionActor
): Promise<CommentDto> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status === "deleted") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }

  const staff = isStaffFull(actor);
  const grader = isGrader(actor);
  const isAuthor = comment.authorId.toString() === actor.id;

  if (!staff && !isAuthor) {
    if (grader) {
      throw new ForbiddenError(
        "TEACHER_MODE_FORBIDDEN",
        "Giáo viên chuyên chấm bài không có quyền chỉnh sửa bình luận của người khác."
      );
    }
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền chỉnh sửa bình luận này."
    );
  }

  if (!staff) {
    const ageMs = Date.now() - new Date(comment.createdAt).getTime();
    if (ageMs > EDIT_WINDOW_MS) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Đã quá thời hạn 15 phút để chỉnh sửa bình luận."
      );
    }
  }

  if (input.bodyDoc !== undefined && input.bodyDoc !== null && !staff) {
    if (grader) {
      throw new ForbiddenError(
        "TEACHER_MODE_FORBIDDEN",
        "Giáo viên chuyên chấm bài không có quyền sử dụng nội dung định dạng nâng cao."
      );
    }
    throw new ForbiddenError(
      "FORBIDDEN",
      "Chỉ giáo viên và quản trị viên mới có quyền dùng nội dung định dạng."
    );
  }

  if (containsBannedWord(input.body)) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Nội dung bình luận chứa từ ngữ không phù hợp."
    );
  }

  comment.body = input.body;
  if (staff && input.bodyDoc !== undefined) {
    comment.bodyDoc = input.bodyDoc ?? undefined;
  }
  if (input.questionNumber !== undefined) {
    comment.questionNumber = input.questionNumber ?? undefined;
  }
  if (input.isSpoiler !== undefined) {
    comment.isSpoiler = input.isSpoiler;
  }
  comment.editedAt = new Date();
  await comment.save();

  const [authorMap, upvotedSet] = await Promise.all([
    buildAuthorMap([comment.authorId, comment.replyToUserId]),
    buildUpvotedSet([comment._id], actor.id),
  ]);
  return serializeComment(comment, actor, authorMap, upvotedSet);
}

export async function deleteComment(
  commentId: string,
  actor: DiscussionActor
): Promise<{ id: string; status: "deleted" }> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status === "deleted") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }

  const staff = isStaffFull(actor);
  const grader = isGrader(actor);
  const isAuthor = comment.authorId.toString() === actor.id;

  if (!staff && !isAuthor) {
    if (grader) {
      throw new ForbiddenError(
        "TEACHER_MODE_FORBIDDEN",
        "Giáo viên chuyên chấm bài không có quyền xóa bình luận của người khác."
      );
    }
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền xóa bình luận này.");
  }

  const hasReplies =
    comment.rootId === null &&
    ((comment.replyCount ?? 0) > 0 ||
      Boolean(
        await DiscussionCommentModel.exists({
          rootId: comment._id,
          status: { $ne: "deleted" },
        })
      ));

  await DiscussionCommentModel.updateOne(
    { _id: comment._id },
    {
      $set: {
        status: "deleted",
        isPinned: false,
        ...(hasReplies ? { body: "Bình luận đã bị xóa" } : {}),
      },
      $unset: {
        pinnedBy: 1,
        pinnedAt: 1,
        bodyDoc: 1,
      },
    }
  );

  if (comment.rootId) {
    await DiscussionCommentModel.updateOne(
      { _id: comment.rootId, replyCount: { $gt: 0 } },
      { $inc: { replyCount: -1 } }
    );
  }

  return { id: comment._id.toString(), status: "deleted" };
}

export async function toggleVote(
  commentId: string,
  actor: DiscussionActor
): Promise<{ upvoted: boolean; upvoteCount: number }> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status !== "visible") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }

  const exam = await assertExamSupportsDiscussion(comment.examId.toString());
  await assertStudentDiscussionUnlocked(exam._id, actor);

  if (comment.authorId.toString() === actor.id) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không thể tự đánh dấu hữu ích cho bình luận của chính mình."
    );
  }

  const actorObjId = new mongoose.Types.ObjectId(actor.id);
  const deletedVote = await DiscussionVoteModel.findOneAndDelete({
    commentId: comment._id,
    userId: actorObjId,
  });

  if (deletedVote) {
    const updated = await DiscussionCommentModel.findOneAndUpdate(
      { _id: comment._id, upvoteCount: { $gt: 0 } },
      { $inc: { upvoteCount: -1 } },
      { returnDocument: "after" }
    );
    return {
      upvoted: false,
      upvoteCount: updated?.upvoteCount ?? Math.max(0, (comment.upvoteCount ?? 1) - 1),
    };
  }

  try {
    await DiscussionVoteModel.create({
      commentId: comment._id,
      userId: actorObjId,
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      return {
        upvoted: true,
        upvoteCount: comment.upvoteCount ?? 0,
      };
    }
    throw err;
  }

  const updated = await DiscussionCommentModel.findOneAndUpdate(
    { _id: comment._id },
    { $inc: { upvoteCount: 1 } },
    { returnDocument: "after" }
  );
  return {
    upvoted: true,
    upvoteCount: updated?.upvoteCount ?? (comment.upvoteCount ?? 0) + 1,
  };
}

export async function pinComment(
  commentId: string,
  actor: DiscussionActor
): Promise<CommentDto> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status !== "visible") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }
  if (comment.rootId !== null) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Chỉ có thể ghim bình luận gốc."
    );
  }

  if (!comment.isPinned) {
    const pinnedCount = await DiscussionCommentModel.countDocuments({
      examId: comment.examId,
      rootId: null,
      isPinned: true,
      status: "visible",
    });
    if (pinnedCount >= MAX_PINNED_PER_EXAM) {
      throw new ConflictError(
        "CONFLICT",
        "Mỗi đề chỉ được ghim tối đa 3 lời giải chuẩn."
      );
    }

    comment.isPinned = true;
    comment.pinnedBy = new mongoose.Types.ObjectId(actor.id);
    comment.pinnedAt = new Date();
    await comment.save();
  }

  const [authorMap, upvotedSet] = await Promise.all([
    buildAuthorMap([comment.authorId]),
    buildUpvotedSet([comment._id], actor.id),
  ]);
  return serializeComment(comment, actor, authorMap, upvotedSet);
}

export async function unpinComment(
  commentId: string,
  actor: DiscussionActor
): Promise<CommentDto> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status === "deleted") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }

  if (comment.isPinned) {
    comment.isPinned = false;
    comment.pinnedBy = undefined;
    comment.pinnedAt = undefined;
    await comment.save();
  }

  const [authorMap, upvotedSet] = await Promise.all([
    buildAuthorMap([comment.authorId]),
    buildUpvotedSet([comment._id], actor.id),
  ]);
  return serializeComment(comment, actor, authorMap, upvotedSet);
}

export async function hideComment(
  commentId: string,
  reason: string,
  actor: DiscussionActor
): Promise<CommentDto> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status === "deleted") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }

  comment.status = "hidden";
  comment.isPinned = false;
  comment.pinnedBy = undefined;
  comment.pinnedAt = undefined;
  comment.moderation = {
    by: new mongoose.Types.ObjectId(actor.id),
    at: new Date(),
    reason: reason.trim(),
  };
  await comment.save();

  const [authorMap, upvotedSet] = await Promise.all([
    buildAuthorMap([comment.authorId, comment.replyToUserId]),
    buildUpvotedSet([comment._id], actor.id),
  ]);
  return serializeComment(comment, actor, authorMap, upvotedSet);
}

export async function restoreComment(
  commentId: string,
  actor: DiscussionActor
): Promise<CommentDto> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status === "deleted") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }

  if (comment.status === "hidden") {
    comment.status = "visible";
    comment.moderation = undefined;
    await comment.save();
  }

  const [authorMap, upvotedSet] = await Promise.all([
    buildAuthorMap([comment.authorId, comment.replyToUserId]),
    buildUpvotedSet([comment._id], actor.id),
  ]);
  return serializeComment(comment, actor, authorMap, upvotedSet);
}

export async function reportComment(
  commentId: string,
  actor: DiscussionActor
): Promise<{ id: string; reportCount: number }> {
  const comment = await DiscussionCommentModel.findById(commentId);
  if (!comment || comment.status !== "visible") {
    throw new NotFoundError("Không tìm thấy bình luận.");
  }

  const exam = await assertExamSupportsDiscussion(comment.examId.toString());
  await assertStudentDiscussionUnlocked(exam._id, actor);

  const actorObjId = new mongoose.Types.ObjectId(actor.id);
  const alreadyReported = (comment.reportedBy ?? []).some(
    (id) => id.toString() === actor.id
  );
  if (alreadyReported) {
    return {
      id: comment._id.toString(),
      reportCount: comment.reportCount ?? 0,
    };
  }

  const updated = await DiscussionCommentModel.findOneAndUpdate(
    {
      _id: comment._id,
      reportedBy: { $ne: actorObjId },
    },
    {
      $addToSet: { reportedBy: actorObjId },
      $inc: { reportCount: 1 },
    },
    { returnDocument: "after" }
  );

  return {
    id: comment._id.toString(),
    reportCount: updated?.reportCount ?? (comment.reportCount ?? 0) + 1,
  };
}

export async function listUnansweredDiscussions(
  query: ListUnansweredQuery,
  actor: DiscussionActor
) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const skip = (page - 1) * limit;
  const cutoff = new Date(Date.now() - UNANSWERED_AGE_MS);

  let examScopeMatch: Record<string, unknown> = {};
  if (actor.role !== "admin") {
    const ownedExams = (await ExamModel.find({
      createdBy: new mongoose.Types.ObjectId(actor.id),
    })
      .select("_id")
      .lean()) as unknown as Array<{ _id: Types.ObjectId }>;
    const ownedExamIds = ownedExams.map((e) => e._id);
    if (ownedExamIds.length === 0) {
      return {
        items: [],
        pagination: { page, limit },
      };
    }
    examScopeMatch = { examId: { $in: ownedExamIds } };
  }

  const rows = await DiscussionCommentModel.aggregate<
    IDiscussionComment & {
      examTitle?: string;
      authorDoc?: LeanUserSummary | null;
    }
  >([
    {
      $match: {
        ...examScopeMatch,
        rootId: null,
        authorRole: "student",
        status: "visible",
        createdAt: { $lte: cutoff },
      },
    },
    {
      $lookup: {
        from: DiscussionCommentModel.collection.name,
        let: { rootId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$rootId", "$$rootId"] },
              status: "visible",
              authorRole: { $in: ["teacher", "admin"] },
            },
          },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: "staffReplies",
      },
    },
    { $match: { "staffReplies.0": { $exists: false } } },
    { $sort: { createdAt: 1 } },
    { $skip: skip },
    { $limit: limit },
    {
      $lookup: {
        from: ExamModel.collection.name,
        localField: "examId",
        foreignField: "_id",
        pipeline: [{ $project: { title: 1 } }],
        as: "examMeta",
      },
    },
    {
      $lookup: {
        from: UserModel.collection.name,
        localField: "authorId",
        foreignField: "_id",
        pipeline: [{ $project: { _id: 1, fullName: 1, role: 1, avatarMediaId: 1 } }],
        as: "authorMeta",
      },
    },
    {
      $set: {
        examTitle: { $ifNull: [{ $first: "$examMeta.title" }, "Đề thi"] },
        authorDoc: { $first: "$authorMeta" },
      },
    },
    { $project: { staffReplies: 0, examMeta: 0, authorMeta: 0 } },
  ]);

  const authorMap = new Map<
    string,
    { fullName: string; role: UserRole; avatarUrl: string | null }
  >();
  const mediaIds = rows
    .map((row) =>
      row.authorDoc?.avatarMediaId ? row.authorDoc.avatarMediaId.toString() : ""
    )
    .filter((id) => /^[0-9a-fA-F]{24}$/.test(id));
  const urlMap =
    mediaIds.length > 0
      ? await resolveMediaUrlsByIds(mediaIds).catch(() => new Map<string, string>())
      : new Map<string, string>();

  for (const row of rows) {
    if (row.authorDoc?._id) {
      const mediaId = row.authorDoc.avatarMediaId
        ? row.authorDoc.avatarMediaId.toString()
        : "";
      authorMap.set(row.authorDoc._id.toString(), {
        fullName: row.authorDoc.fullName?.trim() || "Tài khoản đã xóa",
        role: row.authorDoc.role ?? "student",
        avatarUrl: mediaId ? (urlMap.get(mediaId) ?? null) : null,
      });
    }
  }

  const upvotedSet = await buildUpvotedSet(
    rows.map((r) => r._id),
    actor.id
  );

  return {
    items: rows.map((row) => ({
      examTitle: row.examTitle ?? "Đề thi",
      comment: serializeComment(row, actor, authorMap, upvotedSet),
    })),
    pagination: { page, limit },
  };
}
