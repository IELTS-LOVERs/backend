import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import * as billingService from "../billing/billing.service.js";
import * as mediaService from "../media/media.service.js";
import { ClassModel } from "../classes/class.model.js";
import { InAppNotificationModel } from "../notifications/notification.model.js";
import { CourseChapterModel } from "./course-chapter.model.js";
import { CourseEnrollmentModel } from "./course-enrollment.model.js";
import { CourseLessonProgressModel } from "./course-lesson-progress.model.js";
import { CourseLessonModel } from "./course-lesson.model.js";
import { CourseModel } from "./course.model.js";
import {
  activateCourseFromBillingOrder,
  createLesson,
  deleteLesson,
  enrollInCourse,
  getCourseDetailBySlug,
  grantCourseEnrollments,
  listPublishedCourses,
  listTeacherCourses,
  parseCourseVideoUrl,
  registerCourseBillingHandlers,
  reorderLessons,
  resolveCourseForBillingOrder,
  resolveLessonAccessOrThrow,
  updateLesson,
} from "./course.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("course.service", () => {
  it("resolves uploaded teacher covers in one batch and falls back for absent or missing media", async () => {
    const createdBy = new mongoose.Types.ObjectId();
    const cover = new mongoose.Types.ObjectId();
    const missing = new mongoose.Types.ObjectId();
    const rows = [null, cover, missing].map((coverMediaId) => ({
      _id: new mongoose.Types.ObjectId(), createdBy, coverMediaId,
    }));
    vi.spyOn(CourseModel, "find").mockReturnValueOnce({
      sort: () => ({ lean: async () => rows }),
    } as never);
    const url = "https://example.org/cover.jpg";
    const resolve = vi.spyOn(mediaService, "resolveMediaUrlsByIds")
      .mockResolvedValueOnce(new Map([[cover.toString(), url]]));

    const courses = await listTeacherCourses({ id: createdBy.toString(), role: "teacher" });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith([cover.toString(), missing.toString()]);
    expect(courses.map((course) => course.coverUrl)).toEqual([null, url, null]);
  });

  const origPremium = env.ENABLE_PREMIUM_TIERS;

  afterEach(() => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = origPremium;
  });

  it("parses YouTube and Vimeo URLs into provider + videoId", () => {
    expect(parseCourseVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toEqual({
      provider: "youtube",
      videoId: "dQw4w9WgXcQ",
    });
    expect(parseCourseVideoUrl("https://youtu.be/abcDEF12345")).toEqual({
      provider: "youtube",
      videoId: "abcDEF12345",
    });
    expect(parseCourseVideoUrl("https://vimeo.com/987654321")).toEqual({
      provider: "vimeo",
      videoId: "987654321",
    });
  });

  it("getCourseDetailBySlug strips video.sourceUrl and documents[].mediaId on unauthorized/locked lessons", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const freeLessonId = new mongoose.Types.ObjectId();
    const lockedLessonId = new mongoose.Types.ObjectId();
    const docId1 = new mongoose.Types.ObjectId();
    const docId2 = new mongoose.Types.ObjectId();
    const mediaId1 = new mongoose.Types.ObjectId();
    const mediaId2 = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "writing-70",
        title: "Writing 7.0",
        descriptionText: "Mô tả",
        outcomes: ["Band 7.0"],
        skills: ["writing"],
        accessModel: "standalone",
        priceVnd: 499000,
        unlockMode: "free_order",
        status: "published",
        stats: { enrolledCount: 10, lessonCount: 2, totalDurationSec: 600 },
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: chId, courseId, title: "Chương 1", order: 0 },
        ]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: freeLessonId,
            courseId,
            chapterId: chId,
            title: "Bài học thử",
            order: 0,
            isFreePreview: true,
            video: {
              provider: "youtube",
              sourceUrl: "https://youtu.be/preview1234",
              videoId: "preview1234",
              durationSec: 300,
              completionThresholdPct: 80,
            },
            documents: [
              { _id: docId1, title: "Slide 1", category: "slide", mediaId: mediaId1 },
            ],
            status: "published",
          },
          {
            _id: lockedLessonId,
            courseId,
            chapterId: chId,
            title: "Bài học trả phí",
            order: 1,
            isFreePreview: false,
            video: {
              provider: "youtube",
              sourceUrl: "https://youtu.be/secret12345",
              videoId: "secret12345",
              durationSec: 300,
              completionThresholdPct: 80,
            },
            documents: [
              { _id: docId2, title: "Slide 2", category: "homework", mediaId: mediaId2 },
            ],
            status: "published",
          },
        ]),
      }),
    } as never);

    const detail = await getCourseDetailBySlug("writing-70", undefined);
    const ch = detail.chapters[0]!;
    expect(ch.lessons[0]?.isLocked).toBe(false);
    expect(ch.lessons[0]?.video?.sourceUrl).toBe("https://youtu.be/preview1234");
    expect((ch.lessons[0]?.documents[0] as Record<string, unknown> | undefined)?.mediaId).toBeUndefined();

    expect(ch.lessons[1]?.isLocked).toBe(true);
    expect(ch.lessons[1]?.video?.sourceUrl).toBeUndefined();
    expect((ch.lessons[1]?.video as Record<string, unknown> | undefined)?.videoId).toBeUndefined();
    expect((ch.lessons[1]?.documents[0] as Record<string, unknown> | undefined)?.mediaId).toBeUndefined();
  });

  it("enforces accessModel rules on enrollInCourse", async () => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    const courseId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "pro-course",
        title: "PRO Course",
        accessModel: "pro_included",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);

    await expect(
      enrollInCourse("pro-course", {
        id: studentId.toString(),
        role: "student",
        accountTier: "free",
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "PREMIUM_REQUIRED",
    });

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "standalone-course",
        title: "Standalone Course",
        accessModel: "standalone",
        priceVnd: 599000,
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);

    await expect(
      enrollInCourse("standalone-course", {
        id: studentId.toString(),
        role: "student",
        accountTier: "premium",
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "FORBIDDEN",
    });
  });

  it("grantCourseEnrollments grants access to class students and billing handlers activate VietQR course enrollment", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const courseId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "ielts-found",
        title: "IELTS Foundation",
        createdBy: teacherId,
        defaultDurationDays: 180,
      }),
    } as never);
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: classId,
          teacherId,
          students: [s1, s2],
        }),
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    const upsertSpy = vi
      .spyOn(CourseEnrollmentModel, "bulkWrite")
      .mockResolvedValue({ _id: new mongoose.Types.ObjectId(), status: "active" } as never);
    const incSpy = vi.spyOn(CourseModel, "updateOne").mockResolvedValue({} as never);
    vi.spyOn(InAppNotificationModel, "insertMany").mockResolvedValue([] as never);

    const granted = await grantCourseEnrollments(
      courseId.toString(),
      { classId: classId.toString(), durationDays: 180 },
      { id: teacherId.toString(), role: "teacher" }
    );
    expect(granted.grantedCount).toBe(2);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(incSpy).toHaveBeenCalledWith(
      { _id: courseId },
      { $inc: { "stats.enrolledCount": 2 } }
    );

    // Billing resolver & activator
    registerCourseBillingHandlers();
    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: courseId,
          title: "IELTS Foundation",
          accessModel: "standalone",
          priceVnd: 599000,
          status: "published",
        }),
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);

    const resolved = await resolveCourseForBillingOrder("ielts-found", s1.toString());
    expect(resolved.amountVnd).toBe(599000);
    expect(resolved.courseId).toEqual(courseId);

    vi.spyOn(CourseModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({ _id: courseId, defaultDurationDays: 365 }),
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(null),
      }),
    } as never);
    const actUpsert = vi
      .spyOn(CourseEnrollmentModel, "findOneAndUpdate")
      .mockResolvedValueOnce({} as never);
    vi.spyOn(CourseModel, "updateOne").mockResolvedValueOnce({} as never);

    await activateCourseFromBillingOrder({
      userId: s1.toString(),
      courseId: courseId.toString(),
      orderId: new mongoose.Types.ObjectId(),
      paidAt: new Date("2026-12-08T00:00:00.000Z"),
    });
    expect(actUpsert).toHaveBeenCalledWith(
      { userId: s1, courseId },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: "active",
          source: "vietqr",
        }),
      }),
      expect.anything()
    );

    expect(typeof billingService.registerCourseOrderResolver).toBe("function");
  });

  it("returns 404 (not 400) for COURSE_NOT_FOUND and COURSE_LESSON_NOT_FOUND", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const teacherId = new mongoose.Types.ObjectId();
    const missingLessonId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    await expect(getCourseDetailBySlug("missing-course")).rejects.toMatchObject({
      statusCode: 404,
      errorCode: "COURSE_NOT_FOUND",
    });

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    await expect(
      enrollInCourse("missing-course", {
        id: teacherId.toString(),
        role: "student",
        accountTier: "premium",
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      errorCode: "COURSE_NOT_FOUND",
    });

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "some-course",
        status: "published",
        accessModel: "standalone",
        unlockMode: "free_order",
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    await expect(
      resolveLessonAccessOrThrow({
        slug: "some-course",
        lessonId: missingLessonId.toString(),
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      errorCode: "COURSE_LESSON_NOT_FOUND",
    });

    vi.spyOn(CourseModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        createdBy: teacherId,
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "findOneAndDelete").mockResolvedValueOnce(null);
    await expect(
      deleteLesson(courseId.toString(), missingLessonId.toString(), {
        id: teacherId.toString(),
        role: "teacher",
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      errorCode: "COURSE_LESSON_NOT_FOUND",
    });

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(null),
      }),
    } as never);
    await expect(
      resolveCourseForBillingOrder("missing-course", teacherId.toString())
    ).rejects.toMatchObject({
      statusCode: 404,
      errorCode: "COURSE_NOT_FOUND",
    });
  });

  it("computes myEnrollment.status = 'expired' in listPublishedCourses and getCourseDetailBySlug when expiresAt <= now", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const pastDate = new Date(Date.now() - 60_000);

    vi.spyOn(CourseModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: courseId,
            slug: "expired-course",
            title: "Expired Course",
            accessModel: "standalone",
            unlockMode: "free_order",
            status: "published",
            skills: [],
            outcomes: [],
            stats: { enrolledCount: 1, lessonCount: 0, totalDurationSec: 0 },
          },
        ]),
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([
        {
          _id: new mongoose.Types.ObjectId(),
          userId: studentId,
          courseId,
          status: "active",
          source: "vietqr",
          expiresAt: pastDate,
          completedLessonsCount: 1,
          progressPct: 50,
        },
      ]),
    } as never);

    const list = await listPublishedCourses(
      {},
      { id: studentId.toString(), role: "student", accountTier: "free" }
    );
    expect(list[0]?.hasAccess).toBe(false);
    expect(list[0]?.myEnrollment?.status).toBe("expired");

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "expired-course",
        title: "Expired Course",
        accessModel: "standalone",
        unlockMode: "free_order",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "vietqr",
        expiresAt: pastDate,
        completedLessonsCount: 1,
        progressPct: 50,
      }),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([]),
    } as never);

    const detail = await getCourseDetailBySlug("expired-course", {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });
    expect(detail.hasAccess).toBe(false);
    expect(detail.myEnrollment?.status).toBe("expired");
  });

  it("rejects cross-course chapterId in updateLesson and reorderLessons, and rejects mismatched video.provider", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const courseId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const foreignChapterId = new mongoose.Types.ObjectId();
    const ownChapterId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findById").mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: courseId,
        createdBy: teacherId,
      }),
    } as never);

    // 1. updateLesson with foreign chapterId -> 404
    vi.spyOn(CourseChapterModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    const lessonUpdateSpy = vi.spyOn(CourseLessonModel, "findOneAndUpdate");

    await expect(
      updateLesson(
        courseId.toString(),
        lessonId.toString(),
        { chapterId: foreignChapterId.toString() },
        { id: teacherId.toString(), role: "teacher" }
      )
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(lessonUpdateSpy).not.toHaveBeenCalled();

    // 2. reorderLessons with foreign chapterId -> 404
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: ownChapterId }]),
      }),
    } as never);
    const reorderUpdateSpy = vi.spyOn(CourseLessonModel, "updateOne");

    await expect(
      reorderLessons(
        courseId.toString(),
        [
          { lessonId: lessonId.toString(), chapterId: ownChapterId.toString(), order: 0 },
          {
            lessonId: new mongoose.Types.ObjectId().toString(),
            chapterId: foreignChapterId.toString(),
            order: 1,
          },
        ],
        { id: teacherId.toString(), role: "teacher" }
      )
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(reorderUpdateSpy).not.toHaveBeenCalled();

    // 3. createLesson & updateLesson with mismatched video.provider -> 400 VALIDATION_ERROR
    vi.spyOn(CourseChapterModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({ _id: ownChapterId, courseId }),
    } as never);
    vi.spyOn(CourseLessonModel, "countDocuments").mockResolvedValueOnce(0);

    await expect(
      createLesson(
        courseId.toString(),
        {
          chapterId: ownChapterId.toString(),
          title: "Bài video sai provider",
          isFreePreview: false,
          documents: [],
          requirePracticeSubmit: false,
          status: "published",
          video: {
            provider: "vimeo",
            sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            completionThresholdPct: 80,
          },
        },
        { id: teacherId.toString(), role: "teacher" }
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: "VALIDATION_ERROR" });

    await expect(
      updateLesson(
        courseId.toString(),
        lessonId.toString(),
        {
          video: {
            provider: "youtube",
            sourceUrl: "https://vimeo.com/987654321",
            completionThresholdPct: 80,
          },
        },
        { id: teacherId.toString(), role: "teacher" }
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: "VALIDATION_ERROR" });
  });

  it("enforces requireAuthEvenOnPreview in resolveLessonAccessOrThrow even when isFreePreview=true", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const previewLessonId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "free-preview-course",
        accessModel: "standalone",
        unlockMode: "free_order",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: chId, courseId, order: 0 }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: previewLessonId,
            courseId,
            chapterId: chId,
            order: 0,
            isFreePreview: true,
            status: "published",
          },
        ]),
      }),
    } as never);

    await expect(
      resolveLessonAccessOrThrow({
        slug: "free-preview-course",
        lessonId: previewLessonId.toString(),
        actor: undefined,
        requireAuthEvenOnPreview: true,
      })
    ).rejects.toMatchObject({
      statusCode: 401,
      errorCode: "UNAUTHORIZED",
    });
  });
});
