import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { env } from "../../config/env.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { CourseChapterModel } from "./course-chapter.model.js";
import { CourseEnrollmentModel } from "./course-enrollment.model.js";
import { CourseLessonModel } from "./course-lesson.model.js";
import { CourseModel } from "./course.model.js";
import { courseRoutes } from "./course.routes.js";
import { teacherCourseRoutes } from "./teacher-course.routes.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/courses", courseRoutes);
  testApp.use("/api/teacher/courses", teacherCourseRoutes);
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
  opts: {
    id?: mongoose.Types.ObjectId;
    accountTier?: "free" | "premium";
    teacherMode?: "full" | "grader";
  } = {}
) {
  const id = opts.id ?? new mongoose.Types.ObjectId();
  const sid = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}@test.com`,
    role,
    status: "active",
    accountTier: opts.accountTier ?? "free",
    tokenVersion: 0,
    activeSessionId: sid,
    ...(role === "teacher" && opts.teacherMode
      ? { teacherProfile: { mode: opts.teacherMode } }
      : {}),
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockReturnValue({
    select: vi.fn().mockResolvedValue(user),
  } as never);

  return { id, token: signAccessToken(user, sid) };
}

describe("Courses & Teacher Course Builder HTTP Routes", () => {
  const origPremium = env.ENABLE_PREMIUM_TIERS;

  afterEach(() => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = origPremium;
  });

  it("GET /api/courses works publicly via optionalAuthenticate and attaches enrollment progress when logged in", async () => {
    const courseId = new mongoose.Types.ObjectId();
    vi.spyOn(CourseModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          {
            _id: courseId,
            slug: "ielts-found",
            title: "IELTS Foundation",
            accessModel: "pro_included",
            unlockMode: "free_order",
            status: "published",
            skills: ["reading"],
            outcomes: [],
            stats: { enrolledCount: 3, lessonCount: 4, totalDurationSec: 1200 },
          },
        ]),
      }),
    } as never);

    const anonRes = await fetch(`${baseUrl}/api/courses`);
    expect(anonRes.status).toBe(200);
    const anonBody = (await anonRes.json()) as {
      success: boolean;
      data: Array<{ slug: string; myEnrollment: unknown }>;
    };
    expect(anonBody.data[0]?.slug).toBe("ielts-found");
    expect(anonBody.data[0]?.myEnrollment).toBeNull();

    const { token } = mockAuthUser("student");
    vi.spyOn(CourseEnrollmentModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([
        {
          _id: new mongoose.Types.ObjectId(),
          courseId,
          status: "active",
          source: "pro",
          progressPct: 50,
          completedLessonsCount: 2,
          expiresAt: null,
        },
      ]),
    } as never);

    const authRes = await fetch(`${baseUrl}/api/courses`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authRes.status).toBe(200);
    const authBody = (await authRes.json()) as {
      data: Array<{ myEnrollment: { progressPct: number } | null }>;
    };
    expect(authBody.data[0]?.myEnrollment?.progressPct).toBe(50);
  });

  it("GET /api/courses/:slug/lessons/:lessonId allows anonymous preview for isFreePreview=true and requires auth for locked lessons", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const previewId = new mongoose.Types.ObjectId();
    const paidId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: courseId,
        slug: "ielts-found",
        title: "IELTS Foundation",
        accessModel: "standalone",
        unlockMode: "free_order",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([{ _id: chId, courseId, title: "Ch 1", order: 0 }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          {
            _id: previewId,
            courseId,
            chapterId: chId,
            title: "Học thử",
            order: 0,
            isFreePreview: true,
            video: {
              provider: "youtube",
              sourceUrl: "https://youtu.be/preview1234",
              videoId: "preview1234",
              completionThresholdPct: 80,
            },
            documents: [],
            status: "published",
          },
          {
            _id: paidId,
            courseId,
            chapterId: chId,
            title: "Bài trả phí",
            order: 1,
            isFreePreview: false,
            documents: [],
            status: "published",
          },
        ]),
      }),
    } as never);

    const previewRes = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${previewId.toString()}`
    );
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as {
      data: { lesson: { video?: { sourceUrl?: string } } };
    };
    expect(previewBody.data.lesson.video?.sourceUrl).toBe("https://youtu.be/preview1234");

    const lockedAnonRes = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${paidId.toString()}`
    );
    expect(lockedAnonRes.status).toBe(401);
  });

  it("enforces full-teacher/admin RBAC on /api/teacher/courses/* and blocks grader + student", async () => {
    const { token: studentToken } = mockAuthUser("student");
    const studentRes = await fetch(`${baseUrl}/api/teacher/courses`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(studentRes.status).toBe(403);

    invalidateAuthUserCache();
    const { token: graderToken } = mockAuthUser("teacher", { teacherMode: "grader" });
    const graderRes = await fetch(`${baseUrl}/api/teacher/courses`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(graderRes.status).toBe(403);
    const graderBody = (await graderRes.json()) as { error: { code: string } };
    expect(graderBody.error.code).toBe("TEACHER_MODE_FORBIDDEN");

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        slug: "draft-course",
        title: "Draft Course",
        status: "draft",
        accessModel: "pro_included",
        unlockMode: "free_order",
      }),
    } as never);
    const graderDraftRes = await fetch(`${baseUrl}/api/courses/draft-course`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(graderDraftRes.status).toBe(403);
    const graderDraftBody = (await graderDraftRes.json()) as { error: { code: string } };
    expect(graderDraftBody.error.code).toBe("COURSE_NOT_PUBLISHED");

    invalidateAuthUserCache();
    const { id: teacherId, token: fullTeacherToken } = mockAuthUser("teacher", {
      teacherMode: "full",
    });
    const createdId = new mongoose.Types.ObjectId();
    vi.spyOn(CourseModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(CourseModel, "create").mockResolvedValueOnce({
      _id: createdId,
      slug: "ielts-intensive",
      title: "IELTS Intensive",
      descriptionText: "Khóa luyện chuyên sâu",
      outcomes: ["Band 7.0+"],
      skills: ["writing"],
      accessModel: "pro_or_standalone",
      priceVnd: 990000,
      defaultDurationDays: 180,
      unlockMode: "sequential",
      status: "draft",
      stats: { enrolledCount: 0, lessonCount: 0, totalDurationSec: 0 },
      sortOrder: 0,
      createdBy: teacherId,
    } as never);

    const createRes = await fetch(`${baseUrl}/api/teacher/courses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fullTeacherToken}`,
      },
      body: JSON.stringify({
        slug: "ielts-intensive",
        title: "IELTS Intensive",
        descriptionText: "Khóa luyện chuyên sâu",
        outcomes: ["Band 7.0+"],
        skills: ["writing"],
        accessModel: "pro_or_standalone",
        priceVnd: 990000,
        defaultDurationDays: 180,
        unlockMode: "sequential",
      }),
    });
    expect(createRes.status).toBe(201);
  });
});
