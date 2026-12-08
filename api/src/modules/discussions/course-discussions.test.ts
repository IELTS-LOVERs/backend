import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { signAccessToken } from "../auth/auth.service.js";
import { CourseChapterModel } from "../courses/course-chapter.model.js";
import { CourseEnrollmentModel } from "../courses/course-enrollment.model.js";
import { CourseLessonProgressModel } from "../courses/course-lesson-progress.model.js";
import { CourseLessonModel } from "../courses/course-lesson.model.js";
import { CourseModel } from "../courses/course.model.js";
import { courseRoutes } from "../courses/course.routes.js";
import { ExamModel } from "../exams/exam.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { DiscussionCommentModel } from "./discussion-comment.model.js";
import { DiscussionVoteModel } from "./discussion-vote.model.js";
import { discussionRoutes } from "./discussion.routes.js";
import * as discussionService from "./discussion.service.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/courses", courseRoutes);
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

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  opts: { id?: mongoose.Types.ObjectId; teacherMode?: "full" | "grader" } = {}
) {
  const id = opts.id ?? new mongoose.Types.ObjectId();
  const sid = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}@test.com`,
    fullName: `Test ${role}`,
    role,
    status: "active",
    accountTier: "free",
    tokenVersion: 0,
    activeSessionId: sid,
    ...(role === "teacher" && opts.teacherMode
      ? { teacherProfile: { mode: opts.teacherMode } }
      : {}),
  } as unknown as IUser;
  vi.spyOn(UserModel, "findById").mockReturnValue({
    select: vi.fn().mockResolvedValue(user),
  } as never);
  return { id, user, token: signAccessToken(user, sid) };
}

describe("DiscussionComment courseLessonId XOR invariant & 12 service methods", () => {
  it("enforces XOR between examId and courseLessonId in DiscussionCommentModel validation", async () => {
    const both = new DiscussionCommentModel({
      examId: new mongoose.Types.ObjectId(),
      courseLessonId: new mongoose.Types.ObjectId(),
      authorId: new mongoose.Types.ObjectId(),
      authorRole: "student",
      body: "Test",
    });
    await expect(both.validate()).rejects.toThrow();

    const neither = new DiscussionCommentModel({
      authorId: new mongoose.Types.ObjectId(),
      authorRole: "student",
      body: "Test",
    });
    await expect(neither.validate()).rejects.toThrow();

    const validCourse = new DiscussionCommentModel({
      courseLessonId: new mongoose.Types.ObjectId(),
      authorId: new mongoose.Types.ObjectId(),
      authorRole: "student",
      body: "Câu hỏi bài giảng",
    });
    await expect(validCourse.validate()).resolves.toBeUndefined();
  });

  it("supports GET & POST /api/courses/:slug/lessons/:lessonId/discussions for enrolled students and blocks non-enrolled", async () => {
    const { id: studentId, token } = mockAuthUser("student");
    const courseId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const commentId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: courseId,
        slug: "writing-70",
        accessModel: "standalone",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: lessonId,
        courseId,
        isFreePreview: false,
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "vietqr",
        expiresAt: null,
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValue(2);

    // Not enrolled -> locked
    const lockedRes = await fetch(
      `${baseUrl}/api/courses/writing-70/lessons/${lessonId.toString()}/discussions`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(lockedRes.status).toBe(403);

    // Enrolled -> create comment succeeds
    vi.spyOn(DiscussionCommentModel, "create").mockResolvedValueOnce({
      _id: commentId,
      courseLessonId: lessonId,
      rootId: null,
      authorId: studentId,
      authorRole: "student",
      body: "Thầy cho em hỏi phần Task 1 ạ",
      isSpoiler: false,
      upvoteCount: 0,
      replyCount: 0,
      reportCount: 0,
      isPinned: false,
      status: "visible",
      createdAt: new Date(),
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: studentId, fullName: "Test student", role: "student" },
        ]),
      }),
    } as never);

    const postRes = await fetch(
      `${baseUrl}/api/courses/writing-70/lessons/${lessonId.toString()}/discussions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ body: "Thầy cho em hỏi phần Task 1 ạ" }),
      }
    );
    expect(postRes.status).toBe(201);
    const postBody = (await postRes.json()) as {
      success: boolean;
      data: { courseLessonId?: string; body: string };
    };
    expect(postBody.data.courseLessonId).toBe(lessonId.toString());
  });

  it("handles getReplies, toggleVote, pinComment, reportComment, and listUnansweredDiscussions for courseLessonId without crashing on undefined examId", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const courseId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const rootId = new mongoose.Types.ObjectId();

    const courseDoc = {
      _id: courseId,
      slug: "ielts-found",
      title: "IELTS Foundation",
      accessModel: "standalone",
      status: "published",
      createdBy: teacherId,
    };
    const lessonDoc = {
      _id: lessonId,
      courseId,
      title: "Lesson 1",
      isFreePreview: true,
      status: "published",
    };

    vi.spyOn(CourseModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(courseDoc),
    } as never);
    vi.spyOn(CourseLessonModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(lessonDoc),
    } as never);

    // 1. getReplies
    vi.spyOn(DiscussionCommentModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: rootId,
        courseLessonId: lessonId,
        rootId: null,
        authorId: studentId,
        authorRole: "student",
        status: "visible",
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        skip: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([]),
          }),
        }),
      }),
    } as never);
    const replies = await discussionService.getReplies(
      rootId.toString(),
      { limit: 10 },
      { id: teacherId.toString(), role: "teacher" }
    );
    expect(replies.items).toEqual([]);

    // 2. toggleVote
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: rootId,
      courseLessonId: lessonId,
      authorId: studentId,
      status: "visible",
      upvoteCount: 0,
    } as never);
    vi.spyOn(DiscussionVoteModel, "findOneAndDelete").mockResolvedValueOnce(null);
    vi.spyOn(DiscussionVoteModel, "create").mockResolvedValueOnce({} as never);
    vi.spyOn(DiscussionCommentModel, "findOneAndUpdate").mockResolvedValueOnce({
      upvoteCount: 1,
    } as never);
    const voteRes = await discussionService.toggleVote(rootId.toString(), {
      id: teacherId.toString(),
      role: "teacher",
    });
    expect(voteRes).toEqual({ upvoted: true, upvoteCount: 1 });

    // 3. pinComment counts scoped by courseLessonId
    const countSpy = vi
      .spyOn(DiscussionCommentModel, "countDocuments")
      .mockResolvedValueOnce(0);
    const saveMock = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: rootId,
      courseLessonId: lessonId,
      rootId: null,
      authorId: studentId,
      authorRole: "student",
      body: "Pinned",
      isPinned: false,
      status: "visible",
      createdAt: new Date(),
      save: saveMock,
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(DiscussionVoteModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    await discussionService.pinComment(rootId.toString(), {
      id: teacherId.toString(),
      role: "teacher",
    });
    expect(countSpy).toHaveBeenCalledWith(
      expect.objectContaining({ courseLessonId: lessonId })
    );

    // 4. listUnansweredDiscussions includes owned course lessons
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(CourseModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: courseId }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: lessonId }]),
      }),
    } as never);
    const aggSpy = vi.spyOn(DiscussionCommentModel, "aggregate").mockResolvedValueOnce([
      {
        _id: rootId,
        courseLessonId: lessonId,
        rootId: null,
        authorId: studentId,
        authorRole: "student",
        body: "Câu hỏi chưa trả lời",
        isSpoiler: false,
        upvoteCount: 0,
        replyCount: 0,
        reportCount: 0,
        isPinned: false,
        status: "visible",
        createdAt: new Date(Date.now() - 3 * 3600_000),
        examTitle: "Lesson 1",
        authorDoc: { _id: studentId, fullName: "Student A", role: "student" },
      },
    ]);
    vi.spyOn(DiscussionVoteModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);

    const unanswered = await discussionService.listUnansweredDiscussions(
      { page: 1, limit: 20 },
      { id: teacherId.toString(), role: "teacher" }
    );
    expect(aggSpy).toHaveBeenCalled();
    expect(unanswered.items).toHaveLength(1);
    expect(unanswered.items[0]?.comment.courseLessonId).toBe(lessonId.toString());
  });

  it("blocks enrolled student with 403 COURSE_LESSON_LOCKED across list, create, replies, vote, and report when sequential lesson is locked", async () => {
    const { id: studentId, token } = mockAuthUser("student");
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const l1Id = new mongoose.Types.ObjectId();
    const l2Id = new mongoose.Types.ObjectId();
    const rootId = new mongoose.Types.ObjectId();
    const otherAuthorId = new mongoose.Types.ObjectId();

    const courseDoc = {
      _id: courseId,
      slug: "seq-course",
      title: "Sequential Course",
      accessModel: "standalone",
      unlockMode: "sequential",
      status: "published",
      createdBy: new mongoose.Types.ObjectId(),
    };
    const l1Doc = {
      _id: l1Id,
      courseId,
      chapterId: chId,
      title: "Bài 1",
      order: 0,
      isFreePreview: false,
      video: {
        provider: "youtube",
        sourceUrl: "https://youtu.be/lesson11111",
        videoId: "lesson11111",
        durationSec: 100,
        completionThresholdPct: 80,
      },
      status: "published",
    };
    const l2Doc = {
      _id: l2Id,
      courseId,
      chapterId: chId,
      title: "Bài 2",
      order: 1,
      isFreePreview: false,
      status: "published",
    };

    vi.spyOn(CourseModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(courseDoc),
    } as never);
    vi.spyOn(CourseModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(courseDoc),
    } as never);
    vi.spyOn(CourseLessonModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(l2Doc),
    } as never);
    vi.spyOn(CourseLessonModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(l2Doc),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "vietqr",
        expiresAt: null,
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: chId, courseId, order: 0 }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([l1Doc, l2Doc]),
      }),
    } as never);
    const progressSpy = vi.spyOn(CourseLessonProgressModel, "find").mockReturnValue({
      lean: vi.fn().mockResolvedValue([]), // Lesson 1 NOT completed
    } as never);
    vi.spyOn(DiscussionCommentModel, "countDocuments").mockResolvedValue(3);

    // 1. list
    const listRes = await fetch(
      `${baseUrl}/api/courses/seq-course/lessons/${l2Id.toString()}/discussions`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(listRes.status).toBe(403);
    expect(((await listRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_LESSON_LOCKED"
    );

    // 2. create
    const createRes = await fetch(
      `${baseUrl}/api/courses/seq-course/lessons/${l2Id.toString()}/discussions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ body: "Câu hỏi bài 2" }),
      }
    );
    expect(createRes.status).toBe(403);
    expect(((await createRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_LESSON_LOCKED"
    );

    // 3. replies
    vi.spyOn(DiscussionCommentModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: rootId,
        courseLessonId: l2Id,
        rootId: null,
        authorId: otherAuthorId,
        status: "visible",
      }),
    } as never);
    const repliesRes = await fetch(
      `${baseUrl}/api/discussions/${rootId.toString()}/replies`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(repliesRes.status).toBe(403);
    expect(((await repliesRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_LESSON_LOCKED"
    );

    // 4. vote
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: rootId,
      courseLessonId: l2Id,
      authorId: otherAuthorId,
      status: "visible",
      upvoteCount: 0,
    } as never);
    const voteRes = await fetch(
      `${baseUrl}/api/discussions/${rootId.toString()}/vote`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    expect(voteRes.status).toBe(403);
    expect(((await voteRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_LESSON_LOCKED"
    );

    // 5. report
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce({
      _id: rootId,
      courseLessonId: l2Id,
      authorId: otherAuthorId,
      status: "visible",
      reportedBy: [],
      reportCount: 0,
    } as never);
    const reportRes = await fetch(
      `${baseUrl}/api/discussions/${rootId.toString()}/report`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    expect(reportRes.status).toBe(403);
    expect(((await reportRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_LESSON_LOCKED"
    );

    // Once Lesson 1 is completed, Lesson 2 discussion unlocks
    progressSpy.mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        {
          userId: studentId,
          courseId,
          lessonId: l1Id,
          maxWatchedSec: 90,
          videoCompleted: true,
          completedAt: new Date(),
        },
      ]),
    } as never);
    vi.spyOn(DiscussionCommentModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        limit: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([]),
        }),
      }),
    } as never);
    vi.spyOn(DiscussionCommentModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        skip: vi.fn().mockReturnValueOnce({
          limit: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([]),
          }),
        }),
      }),
    } as never);

    const unlockedListRes = await fetch(
      `${baseUrl}/api/courses/seq-course/lessons/${l2Id.toString()}/discussions`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(unlockedListRes.status).toBe(200);
  });

  it("enforces course owner or admin moderation check on updateComment, deleteComment, pinComment, unpinComment, hideComment, restoreComment", async () => {
    const ownerTeacherId = new mongoose.Types.ObjectId();
    const otherTeacherId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const courseId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const commentId = new mongoose.Types.ObjectId();

    const courseDoc = {
      _id: courseId,
      slug: "owner-mod-course",
      accessModel: "standalone",
      status: "published",
      createdBy: ownerTeacherId,
    };
    const lessonDoc = {
      _id: lessonId,
      courseId,
      isFreePreview: false,
      status: "published",
    };

    vi.spyOn(CourseLessonModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(lessonDoc),
    } as never);
    vi.spyOn(CourseModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue(courseDoc),
    } as never);

    const makeCommentDoc = (overrides: Record<string, unknown> = {}) => ({
      _id: commentId,
      courseLessonId: lessonId,
      rootId: null,
      authorId: studentId,
      authorRole: "student",
      body: "Student question",
      isPinned: false,
      status: "visible",
      createdAt: new Date(Date.now() - 60 * 60_000),
      save: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    });

    const otherTeacher = {
      id: otherTeacherId.toString(),
      role: "teacher",
      teacherMode: "full" as const,
    };
    const ownerTeacher = {
      id: ownerTeacherId.toString(),
      role: "teacher",
      teacherMode: "full" as const,
    };
    const adminActor = { id: adminId.toString(), role: "admin" };

    // Non-owner full teacher is rejected with 403 FORBIDDEN on all 6 moderation actions
    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc() as never
    );
    await expect(
      discussionService.updateComment(
        commentId.toString(),
        { body: "Hijacked edit" },
        otherTeacher
      )
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc() as never
    );
    await expect(
      discussionService.deleteComment(commentId.toString(), otherTeacher)
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc() as never
    );
    await expect(
      discussionService.pinComment(commentId.toString(), otherTeacher)
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc({ isPinned: true }) as never
    );
    await expect(
      discussionService.unpinComment(commentId.toString(), otherTeacher)
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc() as never
    );
    await expect(
      discussionService.hideComment(commentId.toString(), "spam", otherTeacher)
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc({ status: "hidden" }) as never
    );
    await expect(
      discussionService.restoreComment(commentId.toString(), otherTeacher)
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    // Owner full teacher & admin succeed
    vi.spyOn(UserModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);
    vi.spyOn(DiscussionVoteModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc() as never
    );
    const hiddenByOwner = await discussionService.hideComment(
      commentId.toString(),
      "off-topic",
      ownerTeacher
    );
    expect(hiddenByOwner.status).toBe("hidden");

    vi.spyOn(DiscussionCommentModel, "findById").mockResolvedValueOnce(
      makeCommentDoc({ status: "hidden" }) as never
    );
    const restoredByAdmin = await discussionService.restoreComment(
      commentId.toString(),
      adminActor
    );
    expect(restoredByAdmin.status).toBe("visible");
  });
});
