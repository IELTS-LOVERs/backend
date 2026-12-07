import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { DiscussionCommentModel } from "./discussion-comment.model.js";
import { DiscussionVoteModel } from "./discussion-vote.model.js";
import { discussionRoutes } from "./discussion.routes.js";
import { createComment, toggleVote } from "./discussion.service.js";

let server: Server;
let baseUrl: string;

function makeAuthUser(overrides: Partial<IUser> & { role: IUser["role"] }): {
  user: IUser;
  token: string;
} {
  const id = overrides._id ?? new mongoose.Types.ObjectId();
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: overrides.email ?? `${overrides.role}-${id.toString()}@test.com`,
    fullName: overrides.fullName ?? `Test ${overrides.role}`,
    role: overrides.role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: sessionId,
    ...(overrides.teacherProfile ? { teacherProfile: overrides.teacherProfile } : {}),
  } as unknown as IUser;
  const token = signAccessToken(user, sessionId);
  return { user, token };
}

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/discussions", discussionRoutes);
  testApp.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = testApp.listen(0, () => {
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

beforeEach(() => {
  invalidateAuthUserCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

describe("Discussions Phase 9 Challenger", () => {
  it("excludes soft-deleted root comments WITHOUT replies from GET /api/discussions items and totalCount (never leaking deleted body)", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const examId = new mongoose.Types.ObjectId();
    const deletedNoReplyId = new mongoose.Types.ObjectId();
    const deletedWithRepliesId = new mongoose.Types.ObjectId();

    const storedComments = [
      {
        _id: deletedNoReplyId,
        examId,
        rootId: null,
        authorId: student._id,
        authorRole: "student",
        // deleteComment leaves original body untouched when hasReplies === false
        body: "Sensitive deleted comment without replies",
        isSpoiler: false,
        upvoteCount: 0,
        replyCount: 0,
        reportCount: 0,
        isPinned: false,
        status: "deleted",
        createdAt: new Date("2026-12-01T10:00:00Z"),
      },
      {
        _id: deletedWithRepliesId,
        examId,
        rootId: null,
        authorId: student._id,
        authorRole: "student",
        body: "Bình luận đã bị xóa",
        isSpoiler: false,
        upvoteCount: 1,
        replyCount: 1,
        reportCount: 0,
        isPinned: false,
        status: "deleted",
        createdAt: new Date("2026-12-01T09:00:00Z"),
      },
    ];

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          kind: "practice",
          discussionEnabled: true,
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ assignmentId: null }]),
      }),
    } as never);

    // Filter-aware mock of DiscussionCommentModel.find / countDocuments
    const matchesFilter = (
      doc: (typeof storedComments)[number],
      filter: Record<string, unknown>
    ): boolean => {
      if (filter.isPinned !== undefined && doc.isPinned !== filter.isPinned) {
        return false;
      }
      if (filter.$or && Array.isArray(filter.$or)) {
        const orMatched = (filter.$or as Array<Record<string, unknown>>).some((clause) =>
          matchesFilter(doc, clause)
        );
        if (!orMatched) return false;
      }
      if (filter.status) {
        if (typeof filter.status === "string" && doc.status !== filter.status) {
          return false;
        }
        if (
          typeof filter.status === "object" &&
          filter.status !== null &&
          "$in" in filter.status
        ) {
          const allowed = (filter.status as { $in: string[] }).$in;
          if (!allowed.includes(doc.status)) return false;
        }
      }
      if (
        filter.replyCount &&
        typeof filter.replyCount === "object" &&
        "$gt" in filter.replyCount
      ) {
        if (!(doc.replyCount > (filter.replyCount as { $gt: number }).$gt)) {
          return false;
        }
      }
      return true;
    };

    vi.spyOn(DiscussionCommentModel, "find").mockImplementation((filter: unknown) => {
      const f = filter as Record<string, unknown>;
      if ("rootId" in f && typeof f.rootId === "object" && f.rootId !== null && "$in" in f.rootId) {
        return {
          sort: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([]),
          }),
        } as never;
      }
      const matched = storedComments.filter((d) => matchesFilter(d, f));
      if (f.isPinned === true) {
        return {
          sort: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockReturnValueOnce({
              lean: vi.fn().mockResolvedValueOnce(matched),
            }),
          }),
        } as never;
      }
      return {
        sort: vi.fn().mockReturnValueOnce({
          skip: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockReturnValueOnce({
              lean: vi.fn().mockResolvedValueOnce(matched),
            }),
          }),
        }),
      } as never;
    });

    vi.spyOn(DiscussionCommentModel, "countDocuments").mockImplementation((filter: unknown) => {
      const f = filter as Record<string, unknown>;
      return Promise.resolve(storedComments.filter((d) => matchesFilter(d, f)).length) as never;
    });

    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: student._id, fullName: student.fullName, role: "student" },
        ]),
      }),
    } as never);
    vi.spyOn(DiscussionVoteModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    const res = await fetch(`${baseUrl}/api/discussions?examId=${examId.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        totalCount: number;
        items: Array<{ id: string; body: string; status: string }>;
      };
    };

    // Deleted comment with 0 replies MUST NOT be returned or counted, and its original body must never leak
    expect(body.data.items.some((c) => c.id === deletedNoReplyId.toString())).toBe(false);
    expect(JSON.stringify(body.data)).not.toContain(
      "Sensitive deleted comment without replies"
    );
    expect(body.data.totalCount).toBe(1);
    expect(body.data.items.map((c) => c.id)).toEqual([deletedWithRepliesId.toString()]);
  });

  it("flattens reply-to-reply to depth 1 (rootId = parent.rootId) and strips author email", async () => {
    const examId = new mongoose.Types.ObjectId();
    const rootId = new mongoose.Types.ObjectId();
    const reply1Id = new mongoose.Types.ObjectId();
    const originalAuthorId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          kind: "practice",
          discussionEnabled: true,
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ assignmentId: null }]),
      }),
    } as never);
    // Replying to reply1 (which itself has rootId)
    vi.spyOn(DiscussionCommentModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: reply1Id,
        examId,
        rootId,
        authorId: originalAuthorId,
        status: "visible",
      }),
    } as never);

    const createSpy = vi.spyOn(DiscussionCommentModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      examId,
      rootId,
      replyToUserId: originalAuthorId,
      authorId: actorId,
      authorRole: "student",
      body: "@BanA Cảm ơn bạn",
      isSpoiler: false,
      upvoteCount: 0,
      replyCount: 0,
      reportCount: 0,
      isPinned: false,
      status: "visible",
      createdAt: new Date(),
    } as never);
    const incSpy = vi
      .spyOn(DiscussionCommentModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: actorId, fullName: "Student B", role: "student", email: "b@secret.com" },
          { _id: originalAuthorId, fullName: "Bạn A", role: "student", email: "a@secret.com" },
        ]),
      }),
    } as never);

    const dto = await createComment(
      {
        examId: examId.toString(),
        rootId: reply1Id.toString(),
        body: "@BanA Cảm ơn bạn",
        isSpoiler: false,
      },
      { id: actorId.toString(), role: "student" }
    );

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        rootId,
        replyToUserId: originalAuthorId,
      })
    );
    expect(incSpy).toHaveBeenCalledWith({ _id: rootId }, { $inc: { replyCount: 1 } });
    expect(dto.rootId).toBe(rootId.toString());
    expect((dto.author as unknown as Record<string, unknown>).email).toBeUndefined();
    expect(JSON.stringify(dto)).not.toContain("secret.com");
  });

  it("handles parallel toggleVote race via unique index duplicate-key fallback without crashing", async () => {
    const examId = new mongoose.Types.ObjectId();
    const commentId = new mongoose.Types.ObjectId();
    const authorId = new mongoose.Types.ObjectId();
    const voterId = new mongoose.Types.ObjectId();

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValue({
      _id: commentId,
      examId,
      authorId,
      status: "visible",
      upvoteCount: 0,
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          kind: "practice",
          discussionEnabled: true,
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ assignmentId: null }]),
      }),
    } as never);
    vi.spyOn(DiscussionVoteModel, "findOneAndDelete").mockResolvedValue(null as never);

    let voteCreated = false;
    vi.spyOn(DiscussionVoteModel, "create").mockImplementation(async () => {
      if (!voteCreated) {
        voteCreated = true;
        return {} as never;
      }
      throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    });
    vi.spyOn(DiscussionCommentModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: commentId,
      upvoteCount: 1,
    } as never);

    const [r1, r2] = await Promise.all([
      toggleVote(commentId.toString(), { id: voterId.toString(), role: "student" }),
      toggleVote(commentId.toString(), { id: voterId.toString(), role: "student" }),
    ]);

    expect(r1.upvoted).toBe(true);
    expect(r2.upvoted).toBe(true);
    expect(r1.upvoteCount).toBe(1);
  });
});
