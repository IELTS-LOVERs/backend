import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { CourseChapterModel } from "./course-chapter.model.js";
import { CourseEnrollmentModel } from "./course-enrollment.model.js";
import { CourseLessonProgressModel } from "./course-lesson-progress.model.js";
import { CourseLessonModel } from "./course-lesson.model.js";
import { CourseModel } from "./course.model.js";
import {
  getCourseDetailBySlug,
  getCourseLessonDetail,
  isStudentCourseLessonUnlocked,
  updateLessonProgress,
} from "./course.service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Course Sequential Unlock & Progress Sync", () => {
  const origPremium = env.ENABLE_PREMIUM_TIERS;

  afterEach(() => {
    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = origPremium;
  });

  function setupSequentialCourseMocks(opts: {
    examStatus?: "published" | "draft" | null;
    requirePracticeSubmit?: boolean;
    prevMaxWatchedSec?: number;
    prevVideoCompleted?: boolean;
    prevPracticeSubmitted?: boolean;
    prevCompletedAt?: Date | null;
    practiceAttemptSubmitted?: boolean;
  }) {
    const courseId = new mongoose.Types.ObjectId();
    const ch1Id = new mongoose.Types.ObjectId();
    const l1Id = new mongoose.Types.ObjectId();
    const l2Id = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    const course = {
      _id: courseId,
      slug: "ielts-sequential",
      title: "IELTS Sequential Course",
      accessModel: "standalone",
      unlockMode: "sequential",
      status: "published",
      createdBy: new mongoose.Types.ObjectId(),
    };

    const chapters = [{ _id: ch1Id, courseId, title: "Chương 1", order: 0 }];
    const lessons = [
      {
        _id: l1Id,
        courseId,
        chapterId: ch1Id,
        title: "Bài 1",
        order: 0,
        isFreePreview: false,
        video: {
          provider: "youtube",
          sourceUrl: "https://youtu.be/abc12345678",
          videoId: "abc12345678",
          durationSec: 100,
          completionThresholdPct: 80,
        },
        documents: [],
        practiceExamId: examId,
        requirePracticeSubmit: opts.requirePracticeSubmit ?? true,
        status: "published",
      },
      {
        _id: l2Id,
        courseId,
        chapterId: ch1Id,
        title: "Bài 2",
        order: 1,
        isFreePreview: false,
        video: {
          provider: "youtube",
          sourceUrl: "https://youtu.be/xyz12345678",
          videoId: "xyz12345678",
          durationSec: 200,
          completionThresholdPct: 80,
        },
        documents: [],
        requirePracticeSubmit: false,
        status: "published",
      },
    ];

    vi.spyOn(CourseModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(course),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "vietqr",
        expiresAt: null,
        completedLessonsCount: 0,
        progressPct: 0,
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(chapters),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(lessons),
      }),
    } as never);

    const progressDocs =
      opts.prevMaxWatchedSec !== undefined ||
      opts.prevVideoCompleted !== undefined ||
      opts.prevCompletedAt !== undefined
        ? [
            {
              userId: studentId,
              courseId,
              lessonId: l1Id,
              watchedSec: opts.prevMaxWatchedSec ?? 0,
              maxWatchedSec: opts.prevMaxWatchedSec ?? 0,
              videoCompleted: opts.prevVideoCompleted ?? false,
              practiceSubmitted: opts.prevPracticeSubmitted ?? false,
              completedAt: opts.prevCompletedAt ?? null,
            },
          ]
        : [];
    vi.spyOn(CourseLessonProgressModel, "find").mockReturnValue({
      lean: vi.fn().mockResolvedValue(progressDocs),
    } as never);

    vi.spyOn(ExamModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(
          opts.examStatus
            ? [{ _id: examId, title: "Practice 1", status: opts.examStatus }]
            : []
        ),
      }),
    } as never);

    vi.spyOn(AttemptModel, "find").mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(
          opts.practiceAttemptSubmitted ? [{ examId }] : []
        ),
      }),
    } as never);

    const enrollmentUpdateOneSpy = vi
      .spyOn(CourseEnrollmentModel, "updateOne")
      .mockResolvedValue({ modifiedCount: 1 } as never);
    const progressBulkWriteSpy = vi
      .spyOn(CourseLessonProgressModel, "bulkWrite")
      .mockResolvedValue({} as never);
    const progressUpdateManySpy = vi
      .spyOn(CourseLessonProgressModel, "updateMany")
      .mockResolvedValue({ modifiedCount: 1 } as never);

    return {
      courseId,
      l1Id,
      l2Id,
      examId,
      studentId,
      enrollmentUpdateOneSpy,
      progressBulkWriteSpy,
      progressUpdateManySpy,
    };
  }

  it("blocks Lesson 2 with 403 COURSE_LESSON_LOCKED when Lesson 1 video is below threshold or practice not submitted", async () => {
    const { l2Id, studentId } = setupSequentialCourseMocks({
      examStatus: "published",
      requirePracticeSubmit: true,
      prevMaxWatchedSec: 50, // 50% < 80%
      practiceAttemptSubmitted: false,
    });

    await expect(
      getCourseLessonDetail("ielts-sequential", l2Id.toString(), {
        id: studentId.toString(),
        role: "student",
        accountTier: "free",
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "COURSE_LESSON_LOCKED",
    });

    // Video >= 80% but practice NOT submitted -> still locked!
    vi.restoreAllMocks();
    const case2 = setupSequentialCourseMocks({
      examStatus: "published",
      requirePracticeSubmit: true,
      prevMaxWatchedSec: 85,
      prevVideoCompleted: true,
      practiceAttemptSubmitted: false,
    });

    await expect(
      getCourseLessonDetail("ielts-sequential", case2.l2Id.toString(), {
        id: case2.studentId.toString(),
        role: "student",
        accountTier: "free",
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "COURSE_LESSON_LOCKED",
    });
  });

  it("unlocks Lesson 2 when Lesson 1 meets video threshold AND practice exam is submitted", async () => {
    const {
      l1Id,
      l2Id,
      studentId,
      enrollmentUpdateOneSpy,
      progressBulkWriteSpy,
      progressUpdateManySpy,
    } = setupSequentialCourseMocks({
      examStatus: "published",
      requirePracticeSubmit: true,
      prevMaxWatchedSec: 85,
      prevVideoCompleted: true,
      practiceAttemptSubmitted: true,
    });

    const detail = await getCourseLessonDetail("ielts-sequential", l2Id.toString(), {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });
    expect(detail.lesson.id).toBe(l2Id.toString());
    expect(detail.lesson.video?.sourceUrl).toBe("https://youtu.be/xyz12345678");
    expect(detail.course).toMatchObject({ progressPct: 50, completedLessonsCount: 1 });
    expect(progressBulkWriteSpy).toHaveBeenCalled();
    expect(progressUpdateManySpy).toHaveBeenCalled();
    expect(enrollmentUpdateOneSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" }),
      { $max: { completedLessonsCount: 1, progressPct: 50 } }
    );
    const completed = await getCourseLessonDetail("ielts-sequential", l1Id.toString(), {
      id: studentId.toString(), role: "student", accountTier: "free",
    });
    expect(completed.progress).toMatchObject({ practiceSubmitted: true, completedAt: expect.any(Date) });
  });

  it("getCourseDetailBySlug computes and syncs myEnrollment completedLessonsCount & progressPct after practice submission", async () => {
    const {
      studentId,
      enrollmentUpdateOneSpy,
      progressBulkWriteSpy,
      progressUpdateManySpy,
    } = setupSequentialCourseMocks({
      examStatus: "published",
      requirePracticeSubmit: true,
      prevMaxWatchedSec: 85,
      prevVideoCompleted: true,
      practiceAttemptSubmitted: true,
    });

    const detail = await getCourseDetailBySlug("ielts-sequential", {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });

    expect(detail.hasAccess).toBe(true);
    expect(detail.myEnrollment).toMatchObject({
      status: "active",
      completedLessonsCount: 1,
      progressPct: 50,
    });
    expect(detail.chapters[0]?.lessons[0]).toMatchObject({
      isCompleted: true,
      isLocked: false,
    });
    expect(detail.chapters[0]?.lessons[1]).toMatchObject({
      isCompleted: false,
      isLocked: false,
    });
    expect(progressBulkWriteSpy).toHaveBeenCalledTimes(1);
    expect(progressUpdateManySpy).toHaveBeenCalledTimes(1);
    expect(enrollmentUpdateOneSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" }),
      { $max: { completedLessonsCount: 1, progressPct: 50 } }
    );
  });

  it("getCourseDetailBySlug skips progress write-back safely when Mongoose is disconnected and sync methods are unmocked", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const ch1Id = new mongoose.Types.ObjectId();
    const l1Id = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "disconnected-course",
        title: "Disconnected Course",
        accessModel: "standalone",
        unlockMode: "sequential",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: ch1Id, courseId, title: "Ch 1", order: 0 }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: l1Id,
            courseId,
            chapterId: ch1Id,
            title: "Bài 1",
            order: 0,
            isFreePreview: false,
            video: {
              provider: "youtube",
              sourceUrl: "https://youtu.be/abc12345678",
              videoId: "abc12345678",
              durationSec: 100,
              completionThresholdPct: 80,
            },
            documents: [],
            practiceExamId: examId,
            requirePracticeSubmit: true,
            status: "published",
          },
        ]),
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "vietqr",
        expiresAt: null,
        completedLessonsCount: 0,
        progressPct: 0,
      }),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([
        {
          userId: studentId,
          courseId,
          lessonId: l1Id,
          watchedSec: 85,
          maxWatchedSec: 85,
          videoCompleted: true,
          practiceSubmitted: false,
          completedAt: null,
        },
      ]),
    } as never);
    vi.spyOn(ExamModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: examId, title: "Practice 1", status: "published" }]),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ examId }]),
      }),
    } as never);

    const detail = await getCourseDetailBySlug("disconnected-course", {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });

    expect(detail.myEnrollment).toMatchObject({
      completedLessonsCount: 1,
      progressPct: 100,
    });
    expect(detail.chapters[0]?.lessons[0]?.isCompleted).toBe(true);
  });

  it("bypasses requirePracticeSubmit when linked practiceExamId is deleted or unpublished so students are never stuck", async () => {
    const { l2Id, studentId, enrollmentUpdateOneSpy } = setupSequentialCourseMocks({
      examStatus: "draft", // unpublished!
      requirePracticeSubmit: true,
      prevMaxWatchedSec: 85,
      prevVideoCompleted: true,
      practiceAttemptSubmitted: false,
    });

    const detailDraft = await getCourseLessonDetail("ielts-sequential", l2Id.toString(), {
      id: studentId.toString(),
      role: "student",
      accountTier: "free",
    });
    expect(detailDraft.lesson.id).toBe(l2Id.toString());
    expect(detailDraft.course).toMatchObject({ progressPct: 50, completedLessonsCount: 1 });
    expect(enrollmentUpdateOneSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" }),
      { $max: { completedLessonsCount: 1, progressPct: 50 } }
    );

    vi.restoreAllMocks();
    const deletedCase = setupSequentialCourseMocks({
      examStatus: null, // deleted!
      requirePracticeSubmit: true,
      prevMaxWatchedSec: 85,
      prevVideoCompleted: true,
      practiceAttemptSubmitted: false,
    });
    const detailDeleted = await getCourseLessonDetail(
      "ielts-sequential",
      deletedCase.l2Id.toString(),
      {
        id: deletedCase.studentId.toString(),
        role: "student",
        accountTier: "free",
      }
    );
    expect(detailDeleted.lesson.id).toBe(deletedCase.l2Id.toString());
    expect(detailDeleted.course).toMatchObject({ progressPct: 50, completedLessonsCount: 1 });
    expect(deletedCase.enrollmentUpdateOneSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" }),
      { $max: { completedLessonsCount: 1, progressPct: 50 } }
    );
  });

  it("updateLessonProgress updates maxWatchedSec, marks videoCompleted & completedAt, and updates CourseEnrollment progressPct", async () => {
    const { courseId, l1Id, studentId } = setupSequentialCourseMocks({
      examStatus: "published",
      requirePracticeSubmit: false,
      prevMaxWatchedSec: 40,
      practiceAttemptSubmitted: true,
    });

    vi.spyOn(CourseLessonProgressModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        maxWatchedSec: 40,
        videoCompleted: false,
        practiceSubmitted: false,
      }),
    } as never);

    const progressUpsertSpy = vi
      .spyOn(CourseLessonProgressModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        userId: studentId,
        courseId,
        lessonId: l1Id,
        watchedSec: 85,
        maxWatchedSec: 85,
        videoCompleted: true,
        practiceSubmitted: true,
        completedAt: new Date(),
        personalNote: "Ghi chú 01:25",
      } as never);

    vi.spyOn(CourseLessonProgressModel, "countDocuments").mockResolvedValueOnce(1);
    const enrollmentUpdateSpy = vi
      .spyOn(CourseEnrollmentModel, "findOneAndUpdate")
      .mockResolvedValueOnce({
        completedLessonsCount: 1,
        progressPct: 50,
      } as never);

    const res = await updateLessonProgress(
      "ielts-sequential",
      l1Id.toString(),
      { watchedSec: 85, personalNote: "Ghi chú 01:25" },
      { id: studentId.toString(), role: "student", accountTier: "free" }
    );

    expect(progressUpsertSpy).toHaveBeenCalledWith(
      { userId: studentId, lessonId: l1Id },
      expect.objectContaining({
        $set: expect.objectContaining({
          watchedSec: 85,
          videoCompleted: true,
          practiceSubmitted: true,
          personalNote: "Ghi chú 01:25",
        }),
        $max: expect.objectContaining({
          maxWatchedSec: 85,
        }),
      }),
      expect.objectContaining({ upsert: true, returnDocument: "after" })
    );
    expect(enrollmentUpdateSpy).toHaveBeenCalledWith(
      { userId: studentId, courseId },
      expect.objectContaining({
        $set: expect.objectContaining({
          lastLessonId: l1Id,
        }),
        $max: expect.objectContaining({
          completedLessonsCount: 1,
          progressPct: 50,
        }),
      }),
      expect.anything()
    );
    expect(res.enrollmentProgressPct).toBe(50);
  });

  it("CRITICAL paywall fix: updateLessonProgress rejects un-enrolled students even on isFreePreview=true lessons (403) and never upserts CourseEnrollment", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const previewLessonId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    const setupPreviewCourse = (accessModel: "standalone" | "pro_included") => {
      vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: courseId,
          slug: `preview-${accessModel}`,
          accessModel,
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
      vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(null),
      } as never);
      vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      } as never);
    };

    const progressUpsertSpy = vi.spyOn(CourseLessonProgressModel, "findOneAndUpdate");
    const enrollmentUpsertSpy = vi.spyOn(CourseEnrollmentModel, "findOneAndUpdate");

    setupPreviewCourse("standalone");
    await expect(
      updateLessonProgress(
        "preview-standalone",
        previewLessonId.toString(),
        { watchedSec: 120, markCompleted: true },
        { id: studentId.toString(), role: "student", accountTier: "free" }
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "COURSE_NOT_ENROLLED",
    });
    expect(progressUpsertSpy).not.toHaveBeenCalled();
    expect(enrollmentUpsertSpy).not.toHaveBeenCalled();

    (env as { ENABLE_PREMIUM_TIERS: boolean }).ENABLE_PREMIUM_TIERS = true;
    setupPreviewCourse("pro_included");
    await expect(
      updateLessonProgress(
        "preview-pro_included",
        previewLessonId.toString(),
        { watchedSec: 120, markCompleted: true },
        { id: studentId.toString(), role: "student", accountTier: "free" }
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "PREMIUM_REQUIRED",
    });
    expect(progressUpsertSpy).not.toHaveBeenCalled();
    expect(enrollmentUpsertSpy).not.toHaveBeenCalled();
  });

  it("updateLessonProgress skips CourseEnrollmentModel upsert when actor is staff (teacher/admin)", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const teacherId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "staff-preview",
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
            _id: lessonId,
            courseId,
            chapterId: chId,
            order: 0,
            isFreePreview: false,
            status: "published",
          },
        ]),
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([]),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "findOneAndUpdate").mockResolvedValueOnce({
      watchedSec: 50,
      maxWatchedSec: 50,
      videoCompleted: false,
      practiceSubmitted: false,
      personalNote: "",
      completedAt: null,
    } as never);
    vi.spyOn(CourseLessonProgressModel, "countDocuments").mockResolvedValueOnce(0);
    const enrollmentUpsertSpy = vi.spyOn(CourseEnrollmentModel, "findOneAndUpdate");

    const res = await updateLessonProgress(
      "staff-preview",
      lessonId.toString(),
      { watchedSec: 50 },
      { id: teacherId.toString(), role: "teacher", teacherMode: "full" }
    );
    expect(enrollmentUpsertSpy).not.toHaveBeenCalled();
    expect(res.completedLessonsCount).toBe(0);
  });

  it("isStudentCourseLessonUnlocked returns false for locked sequential lessons and true once unlocked", async () => {
    const courseId = new mongoose.Types.ObjectId();
    const chId = new mongoose.Types.ObjectId();
    const l1Id = new mongoose.Types.ObjectId();
    const l2Id = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    const setupHelperMocks = (l1Completed: boolean) => {
      vi.spyOn(CourseModel, "findById").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: courseId,
          slug: "seq-helper",
          accessModel: "standalone",
          unlockMode: "sequential",
          status: "published",
        }),
      } as never);
      vi.spyOn(CourseLessonModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: l2Id,
          courseId,
          chapterId: chId,
          order: 1,
          isFreePreview: false,
          status: "published",
        }),
      } as never);
      vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: new mongoose.Types.ObjectId(),
          userId: studentId,
          courseId,
          status: "active",
          source: "vietqr",
          expiresAt: null,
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
              _id: l1Id,
              courseId,
              chapterId: chId,
              order: 0,
              isFreePreview: false,
              video: { provider: "youtube", sourceUrl: "https://youtu.be/aaa11111", videoId: "aaa11111", durationSec: 100, completionThresholdPct: 80 },
              status: "published",
            },
            {
              _id: l2Id,
              courseId,
              chapterId: chId,
              order: 1,
              isFreePreview: false,
              status: "published",
            },
          ]),
        }),
      } as never);
      vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(
          l1Completed
            ? [{ userId: studentId, courseId, lessonId: l1Id, maxWatchedSec: 90, videoCompleted: true, completedAt: new Date() }]
            : []
        ),
      } as never);
    };

    setupHelperMocks(false);
    await expect(
      isStudentCourseLessonUnlocked(courseId.toString(), l2Id.toString(), studentId.toString(), {
        id: studentId.toString(),
        role: "student",
      })
    ).resolves.toBe(false);

    setupHelperMocks(true);
    await expect(
      isStudentCourseLessonUnlocked(courseId.toString(), l2Id.toString(), studentId.toString(), {
        id: studentId.toString(),
        role: "student",
      })
    ).resolves.toBe(true);
  });
});
