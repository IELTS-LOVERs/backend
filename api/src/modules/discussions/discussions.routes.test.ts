import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { DiscussionCommentModel } from "./discussion-comment.model.js";
import { DiscussionVoteModel } from "./discussion-vote.model.js";
import { discussionRoutes } from "./discussion.routes.js";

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

describe("Discussions routes, visibility, RBAC & moderation", () => {
  it("returns 404 when exam is not practice or has discussionEnabled === false", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const examId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          kind: "mock",
          discussionEnabled: true,
        }),
      }),
    } as never);

    const mockRes = await fetch(
      `${baseUrl}/api/discussions?examId=${examId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(mockRes.status).toBe(404);

    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: examId,
          kind: "practice",
          discussionEnabled: false,
        }),
      }),
    } as never);

    const disabledRes = await fetch(
      `${baseUrl}/api/discussions/exam/${examId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(disabledRes.status).toBe(404);
  });

  it("locks GET /api/discussions, GET /:id/replies, and POST /api/discussions with 403 DISCUSSION_LOCKED (with totalCount) when student has no submitted unlocked attempt", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const examId = new mongoose.Types.ObjectId();
    const hiddenAssignmentId = new mongoose.Types.ObjectId();
    const rootId = new mongoose.Types.ObjectId();

    const mockPracticeExam = () =>
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: examId,
            kind: "practice",
            discussionEnabled: true,
          }),
        }),
      } as never);

    // 1. GET /api/discussions when student has only a hidden assignment attempt
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    mockPracticeExam();
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ assignmentId: hiddenAssignmentId }]),
      }),
    } as never);
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: hiddenAssignmentId }]),
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(12 as never);

    const listRes = await fetch(
      `${baseUrl}/api/discussions?examId=${examId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(listRes.status).toBe(403);
    const listBody = (await listRes.json()) as {
      error: { code: string; details: { locked: boolean; totalCount: number } };
    };
    expect(listBody.error.code).toBe("DISCUSSION_LOCKED");
    expect(listBody.error.details).toEqual({ locked: true, totalCount: 12 });

    // 2. GET /api/discussions/:id/replies when locked
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(DiscussionCommentModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: rootId,
        examId,
        rootId: null,
        status: "visible",
      }),
    } as never);
    mockPracticeExam();
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(5 as never);

    const repliesRes = await fetch(
      `${baseUrl}/api/discussions/${rootId.toString()}/replies`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(repliesRes.status).toBe(403);
    const repliesBody = (await repliesRes.json()) as {
      error: { code: string; details: { locked: boolean; totalCount: number } };
    };
    expect(repliesBody.error.code).toBe("DISCUSSION_LOCKED");
    expect(repliesBody.error.details).toEqual({ locked: true, totalCount: 5 });

    // 3. POST /api/discussions when locked
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    mockPracticeExam();
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(3 as never);

    const postRes = await fetch(`${baseUrl}/api/discussions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        examId: examId.toString(),
        body: "Tại sao câu 3 chọn B vậy ạ?",
      }),
    });
    expect(postRes.status).toBe(403);
    const postBody = (await postRes.json()) as {
      error: { code: string; details: { locked: boolean; totalCount: number } };
    };
    expect(postBody.error.code).toBe("DISCUSSION_LOCKED");
    expect(postBody.error.details).toEqual({ locked: true, totalCount: 3 });
  });

  it("enforces student plain-text only, profanity filter, rate limit 10/10m, and masks deleted users & hidden emails", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const examId = new mongoose.Types.ObjectId();

    const setupUnlockedStudent = () => {
      invalidateAuthUserCache();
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
    };

    // Student cannot post bodyDoc
    setupUnlockedStudent();
    const docRes = await fetch(`${baseUrl}/api/discussions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        examId: examId.toString(),
        body: "Plain fallback",
        bodyDoc: { type: "doc", content: [] },
      }),
    });
    expect(docRes.status).toBe(403);

    // Banned word filter -> 400 VALIDATION_ERROR
    setupUnlockedStudent();
    const profanityRes = await fetch(`${baseUrl}/api/discussions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        examId: examId.toString(),
        body: "Bài này viết như shit vậy",
      }),
    });
    expect(profanityRes.status).toBe(400);
    const profanityBody = (await profanityRes.json()) as { error: { code: string } };
    expect(profanityBody.error.code).toBe("VALIDATION_ERROR");

    // 8 more valid posts (total 10 hits through rate limiter) -> 11th returns 429 TOO_MANY_REQUESTS
    vi.spyOn(UserModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { _id: student._id, fullName: student.fullName, role: "student" },
        ]),
      }),
    } as never);

    for (let i = 0; i < 8; i += 1) {
      setupUnlockedStudent();
      vi.spyOn(DiscussionCommentModel, "create").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        examId,
        rootId: null,
        authorId: student._id,
        authorRole: "student",
        body: `Câu hỏi ${i + 1}`,
        upvoteCount: 0,
        replyCount: 0,
        reportCount: 0,
        isPinned: false,
        isSpoiler: false,
        status: "visible",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);

      const okRes = await fetch(`${baseUrl}/api/discussions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          examId: examId.toString(),
          body: `Câu hỏi ${i + 1}`,
        }),
      });
      expect(okRes.status).toBe(201);
      const okBody = (await okRes.json()) as {
        data: { author: Record<string, unknown> };
      };
      expect(okBody.data.author.email).toBeUndefined();
    }

    // 11th request hits rate limit -> 429 TOO_MANY_REQUESTS
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    const rateRes = await fetch(`${baseUrl}/api/discussions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        examId: examId.toString(),
        body: "Câu hỏi 11",
      }),
    });
    expect(rateRes.status).toBe(429);
    const rateBody = (await rateRes.json()) as { error: { code: string } };
    expect(rateBody.error.code).toBe("TOO_MANY_REQUESTS");
  });

  it("enforces grader RBAC (reply-only, no root, no pin/hide/unanswered/bodyDoc)", async () => {
    const { user: grader, token } = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "grader",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    const examId = new mongoose.Types.ObjectId();
    const rootId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    // Grader cannot create root comment
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(grader),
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

    const rootPostRes = await fetch(`${baseUrl}/api/discussions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        examId: examId.toString(),
        body: "Root comment by grader",
      }),
    });
    expect(rootPostRes.status).toBe(403);
    expect(((await rootPostRes.json()) as { error: { code: string } }).error.code).toBe(
      "TEACHER_MODE_FORBIDDEN"
    );

    // Grader CAN reply to an existing root comment
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(grader),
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
    vi.spyOn(DiscussionCommentModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: rootId,
        examId,
        rootId: null,
        authorId: studentId,
        status: "visible",
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      examId,
      rootId,
      replyToUserId: studentId,
      authorId: grader._id,
      authorRole: "teacher",
      body: "Giải thích từ câu gốc",
      upvoteCount: 0,
      replyCount: 0,
      reportCount: 0,
      isPinned: false,
      isSpoiler: false,
      status: "visible",
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    vi.spyOn(DiscussionCommentModel, "updateOne").mockResolvedValueOnce({
      modifiedCount: 1,
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: grader._id, fullName: grader.fullName, role: "teacher" },
          { _id: studentId, fullName: "Student A", role: "student" },
        ]),
      }),
    } as never);

    const replyRes = await fetch(`${baseUrl}/api/discussions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        examId: examId.toString(),
        rootId: rootId.toString(),
        body: "Giải thích từ câu gốc",
      }),
    });
    expect(replyRes.status).toBe(201);

    // Grader cannot pin or access /unanswered
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(grader),
    } as never);
    const pinRes = await fetch(
      `${baseUrl}/api/discussions/${rootId.toString()}/pin`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    expect(pinRes.status).toBe(403);
    expect(((await pinRes.json()) as { error: { code: string } }).error.code).toBe(
      "TEACHER_MODE_FORBIDDEN"
    );

    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(grader),
    } as never);
    const unansweredRes = await fetch(`${baseUrl}/api/discussions/unanswered`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(unansweredRes.status).toBe(403);
    expect(
      ((await unansweredRes.json()) as { error: { code: string } }).error.code
    ).toBe("TEACHER_MODE_FORBIDDEN");
  });

  it("blocks self-upvote, toggles vote atomically, enforces max 3 pins (409), and handles 15m edit + soft delete", async () => {
    const { user: student, token: studentToken } = makeAuthUser({ role: "student" });
    const { user: staff, token: staffToken } = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "full",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    const examId = new mongoose.Types.ObjectId();
    const commentId = new mongoose.Types.ObjectId();

    // 1. Self-upvote -> 403 FORBIDDEN
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: commentId,
      examId,
      authorId: student._id,
      status: "visible",
      upvoteCount: 0,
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

    const selfVoteRes = await fetch(
      `${baseUrl}/api/discussions/${commentId.toString()}/vote`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${studentToken}` },
      }
    );
    expect(selfVoteRes.status).toBe(403);

    // 2. Staff upvote student's comment -> 200 { upvoted: true, upvoteCount: 1 }
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(staff),
    } as never);
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: commentId,
      examId,
      authorId: student._id,
      status: "visible",
      upvoteCount: 0,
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
    vi.spyOn(DiscussionVoteModel, "findOneAndDelete").mockResolvedValueOnce(
      null as never
    );
    vi.spyOn(DiscussionVoteModel, "create").mockResolvedValueOnce({} as never);
    vi.spyOn(DiscussionCommentModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: commentId,
      upvoteCount: 1,
    } as never);

    const voteRes = await fetch(
      `${baseUrl}/api/discussions/${commentId.toString()}/vote`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${staffToken}` },
      }
    );
    expect(voteRes.status).toBe(200);
    const voteBody = (await voteRes.json()) as {
      data: { upvoted: boolean; upvoteCount: number };
    };
    expect(voteBody.data).toEqual({ upvoted: true, upvoteCount: 1 });

    // 3. Pin limit 3 -> 409 CONFLICT
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(staff),
    } as never);
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: commentId,
      examId,
      rootId: null,
      authorId: student._id,
      status: "visible",
      isPinned: false,
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(
      3 as never
    );

    const pinLimitRes = await fetch(
      `${baseUrl}/api/discussions/${commentId.toString()}/pin`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${staffToken}` },
      }
    );
    expect(pinLimitRes.status).toBe(409);
    const pinLimitBody = (await pinLimitRes.json()) as { error: { code: string } };
    expect(pinLimitBody.error.code).toBe("CONFLICT");

    // 4. Author edit after 15 minutes -> 403 FORBIDDEN
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: commentId,
      examId,
      rootId: null,
      authorId: student._id,
      status: "visible",
      createdAt: new Date(Date.now() - 20 * 60_000),
    } as never);

    const lateEditRes = await fetch(
      `${baseUrl}/api/discussions/${commentId.toString()}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${studentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body: "Edited too late" }),
      }
    );
    expect(lateEditRes.status).toBe(403);

    // 5. Soft delete root comment with replies preserves placeholder text
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: commentId,
      examId,
      rootId: null,
      authorId: student._id,
      status: "visible",
      replyCount: 2,
    } as never);
    const deleteUpdateSpy = vi
      .spyOn(DiscussionCommentModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const delRes = await fetch(
      `${baseUrl}/api/discussions/${commentId.toString()}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${studentToken}` },
      }
    );
    expect(delRes.status).toBe(200);
    expect(deleteUpdateSpy).toHaveBeenCalledWith(
      { _id: commentId },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: "deleted",
          body: "Bình luận đã bị xóa",
        }),
        $unset: {
          pinnedBy: 1,
          pinnedAt: 1,
          bodyDoc: 1,
        },
      })
    );
  });

  it("returns 200 { locked: true, totalCount, pinned: [], items: [], nextCursor: null } for lockedPreview=1/true on GET list endpoints while keeping 403 on vote/replies/POST", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const examId = new mongoose.Types.ObjectId();
    const commentId = new mongoose.Types.ObjectId();

    const mockPracticeExam = () =>
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: examId,
            kind: "practice",
            discussionEnabled: true,
          }),
        }),
      } as never);

    // 1. GET /api/discussions?examId=...&lockedPreview=1 when locked -> 200 locked stub
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    mockPracticeExam();
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(7 as never);
    const findSpy = vi.spyOn(DiscussionCommentModel, "find");

    const previewRes = await fetch(
      `${baseUrl}/api/discussions?examId=${examId.toString()}&lockedPreview=1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      data: {
        locked: boolean;
        totalCount: number;
        pinned: unknown[];
        items: unknown[];
        nextCursor: null;
      };
    };
    expect(previewBody.data).toEqual({
      locked: true,
      totalCount: 7,
      pinned: [],
      items: [],
      nextCursor: null,
    });
    expect(findSpy).not.toHaveBeenCalled();

    // 2. GET /api/discussions/exam/:examId?lockedPreview=true when locked -> 200 locked stub
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    mockPracticeExam();
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(4 as never);

    const byExamRes = await fetch(
      `${baseUrl}/api/discussions/exam/${examId.toString()}?lockedPreview=true`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(byExamRes.status).toBe(200);
    const byExamBody = (await byExamRes.json()) as {
      data: {
        locked: boolean;
        totalCount: number;
        pinned: unknown[];
        items: unknown[];
        nextCursor: null;
      };
    };
    expect(byExamBody.data).toEqual({
      locked: true,
      totalCount: 4,
      pinned: [],
      items: [],
      nextCursor: null,
    });

    // 3. POST /api/discussions/:id/vote when locked -> still 403 DISCUSSION_LOCKED
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(student),
    } as never);
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: commentId,
      examId,
      authorId: new mongoose.Types.ObjectId(),
      status: "visible",
      upvoteCount: 0,
    } as never);
    mockPracticeExam();
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(4 as never);

    const voteRes = await fetch(
      `${baseUrl}/api/discussions/${commentId.toString()}/vote`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    expect(voteRes.status).toBe(403);
    expect(((await voteRes.json()) as { error: { code: string } }).error.code).toBe(
      "DISCUSSION_LOCKED"
    );
  });

  it("defensively masks body and omits bodyDoc for deleted comments with replies in listDiscussions", async () => {
    const { user: student, token } = makeAuthUser({ role: "student" });
    const examId = new mongoose.Types.ObjectId();
    const deletedWithRepliesId = new mongoose.Types.ObjectId();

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

    vi.spyOn(DiscussionCommentModel, "find")
      .mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([]),
          }),
        }),
      } as never)
      .mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          skip: vi.fn().mockReturnValueOnce({
            limit: vi.fn().mockReturnValueOnce({
              lean: vi.fn().mockResolvedValueOnce([
                {
                  _id: deletedWithRepliesId,
                  examId,
                  rootId: null,
                  authorId: student._id,
                  authorRole: "student",
                  body: "Legacy unmasked deleted text",
                  bodyDoc: { type: "doc", content: [{ type: "paragraph" }] },
                  isSpoiler: false,
                  upvoteCount: 0,
                  replyCount: 2,
                  reportCount: 0,
                  isPinned: false,
                  status: "deleted",
                  createdAt: new Date(),
                },
              ]),
            }),
          }),
        }),
      } as never)
      .mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([]),
        }),
      } as never);

    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValueOnce(1 as never);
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
        items: Array<{ id: string; body: string; bodyDoc?: unknown }>;
      };
    };
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].body).toBe("Bình luận đã bị xóa");
    expect(body.data.items[0].bodyDoc).toBeUndefined();
    expect(JSON.stringify(body.data)).not.toContain("Legacy unmasked deleted text");
  });

  it("GET /api/discussions/unanswered scopes teacher (full) to owned exams, returns empty if none owned, and leaves admin unscoped", async () => {
    const { user: staff, token: staffToken } = makeAuthUser({
      role: "teacher",
      teacherProfile: {
        mode: "full",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    });
    const { user: admin, token: adminToken } = makeAuthUser({ role: "admin" });
    const commentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const deletedAuthorId = new mongoose.Types.ObjectId();

    // 1. Teacher owning 1 exam -> aggregate $match includes examId: { $in: [examId] }
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(staff),
    } as never);
    const examFindSpy = vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: examId }]),
      }),
    } as never);
    const aggSpy = vi.spyOn(DiscussionCommentModel, "aggregate").mockResolvedValueOnce([
      {
        _id: commentId,
        examId,
        rootId: null,
        authorId: deletedAuthorId,
        authorRole: "student",
        body: "Em chưa hiểu câu 12 ạ",
        upvoteCount: 1,
        replyCount: 0,
        reportCount: 0,
        isPinned: false,
        isSpoiler: false,
        status: "visible",
        createdAt: new Date(Date.now() - 3 * 60 * 60_000),
        examTitle: "Cambridge 18 Test 1",
        authorDoc: null,
      },
    ] as never);
    vi.spyOn(DiscussionVoteModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    const res = await fetch(`${baseUrl}/api/discussions/unanswered`, {
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        items: Array<{
          examTitle: string;
          comment: { author: { fullName: string; email?: string } };
        }>;
      };
    };
    expect(examFindSpy).toHaveBeenCalledWith({ createdBy: staff._id });
    const teacherMatchStage = (
      aggSpy.mock.calls[0]?.[0] as Array<{ $match?: Record<string, unknown> }>
    )?.[0]?.$match;
    expect(teacherMatchStage?.examId).toEqual({ $in: [examId] });
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].examTitle).toBe("Cambridge 18 Test 1");
    expect(body.data.items[0].comment.author.fullName).toBe("Tài khoản đã xóa");
    expect(body.data.items[0].comment.author.email).toBeUndefined();

    // 2. Teacher owning 0 exams -> returns [] without running aggregate
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(staff),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    aggSpy.mockClear();

    const emptyRes = await fetch(`${baseUrl}/api/discussions/unanswered`, {
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as {
      data: { items: unknown[]; pagination: { page: number; limit: number } };
    };
    expect(emptyBody.data.items).toEqual([]);
    expect(aggSpy).not.toHaveBeenCalled();

    // 3. Admin -> unscoped (no ExamModel.find, no examId filter in $match)
    invalidateAuthUserCache();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValueOnce(admin),
    } as never);
    examFindSpy.mockClear();
    aggSpy.mockResolvedValueOnce([] as never);

    const adminRes = await fetch(`${baseUrl}/api/discussions/unanswered`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminRes.status).toBe(200);
    expect(examFindSpy).not.toHaveBeenCalled();
    const adminMatchStage = (
      aggSpy.mock.calls[0]?.[0] as Array<{ $match?: Record<string, unknown> }>
    )?.[0]?.$match;
    expect(adminMatchStage?.examId).toBeUndefined();
  });
});
