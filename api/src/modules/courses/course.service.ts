import mongoose, { type Types } from "mongoose";
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from "../../common/errors/AppError.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { logger } from "../../common/utils/logger.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import {
  registerCourseOrderResolver,
  registerCoursePaymentActivator,
  type CourseOrderResolution,
} from "../billing/billing.service.js";
import { ClassModel } from "../classes/class.model.js";
import { DiscussionCommentModel } from "../discussions/discussion-comment.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { resolveMediaUrlsByIds } from "../media/media.service.js";
import { notifyUser, notifyUsersBulk } from "../notifications/notification.service.js";
import { collectRichDocMediaIds } from "../rich-text/rich-doc.validation.js";
import { UserModel, type TeacherMode } from "../users/user.model.js";
import { CourseChapterModel, type ICourseChapter } from "./course-chapter.model.js";
import {
  CourseEnrollmentModel,
  type ICourseEnrollment,
} from "./course-enrollment.model.js";
import {
  CourseLessonProgressModel,
  type ICourseLessonProgress,
} from "./course-lesson-progress.model.js";
import {
  CourseLessonModel,
  type CourseVideoProvider,
  type ICourseLesson,
} from "./course-lesson.model.js";
import { CourseModel, type ICourse } from "./course.model.js";
import type {
  CreateChapterBody,
  CreateCourseBody,
  CreateLessonBody,
  GrantCourseEnrollmentBody,
  ListCourseEnrollmentsQuery,
  ListPublicCoursesQuery,
  ReorderLessonsBody,
  UpdateChapterBody,
  UpdateCourseBody,
  UpdateCourseEnrollmentBody,
  UpdateLessonBody,
  UpdateLessonProgressBody,
} from "./course.validation.js";

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export interface CourseActor {
  id: string;
  role: string;
  accountTier?: string;
  proExpiresAt?: Date | null;
  proTrialEndsAt?: Date | null;
  teacherMode?: TeacherMode;
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: number }).code === 11000
  );
}

function isStaffActor(actor?: CourseActor | null): boolean {
  return Boolean(
    actor &&
      (actor.role === "admin" ||
        (actor.role === "teacher" && actor.teacherMode !== "grader"))
  );
}

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown })?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

export function parseCourseVideoUrl(sourceUrl: string): {
  provider: CourseVideoProvider;
  videoId: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl.trim());
  } catch {
    throw new BadRequestError("VALIDATION_ERROR", "Link video không hợp lệ.");
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    const id = parsed.pathname.split("/").filter(Boolean)[0];
    if (id && /^[a-zA-Z0-9_-]{6,32}$/.test(id)) {
      return { provider: "youtube", videoId: id };
    }
  }

  if (host === "youtube.com" || host === "m.youtube.com" || host === "youtube-nocookie.com") {
    const vParam = parsed.searchParams.get("v");
    if (vParam && /^[a-zA-Z0-9_-]{6,32}$/.test(vParam)) {
      return { provider: "youtube", videoId: vParam };
    }
    const segs = parsed.pathname.split("/").filter(Boolean);
    if ((segs[0] === "embed" || segs[0] === "shorts" || segs[0] === "live") && segs[1]) {
      if (/^[a-zA-Z0-9_-]{6,32}$/.test(segs[1])) {
        return { provider: "youtube", videoId: segs[1] };
      }
    }
  }

  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const segs = parsed.pathname.split("/").filter(Boolean);
    const candidate = segs[0] === "video" ? segs[1] : segs[0];
    if (candidate && /^\d{4,20}$/.test(candidate)) {
      return { provider: "vimeo", videoId: candidate };
    }
  }

  throw new BadRequestError(
    "VALIDATION_ERROR",
    "Chỉ hỗ trợ link video YouTube hoặc Vimeo hợp lệ."
  );
}

function resolveEnrollmentDtoStatus(
  enrollment: Pick<ICourseEnrollment, "status" | "expiresAt">,
  now = new Date()
): ICourseEnrollment["status"] {
  if (
    enrollment.status === "active" &&
    enrollment.expiresAt &&
    new Date(enrollment.expiresAt).getTime() <= now.getTime()
  ) {
    return "expired";
  }
  return enrollment.status;
}

function isEnrollmentCurrentlyActive(
  enrollment: Pick<ICourseEnrollment, "status" | "expiresAt" | "source"> | null | undefined,
  actor: CourseActor | undefined,
  now = new Date()
): boolean {
  if (!enrollment || enrollment.status !== "active") return false;
  if (enrollment.expiresAt && new Date(enrollment.expiresAt).getTime() <= now.getTime()) {
    return false;
  }
  if (enrollment.source === "pro" && actor && !hasProAccess(actor, now)) {
    return false;
  }
  return true;
}

export function hasStudentCourseAccess(
  course: Pick<ICourse, "accessModel">,
  enrollment: Pick<ICourseEnrollment, "status" | "expiresAt" | "source"> | null | undefined,
  actor: CourseActor | undefined,
  now = new Date()
): boolean {
  if (isStaffActor(actor)) return true;
  if (!actor) return false;
  if (enrollment?.status === "revoked") return false;

  if (isEnrollmentCurrentlyActive(enrollment, actor, now)) {
    return true;
  }

  if (
    (course.accessModel === "pro_included" || course.accessModel === "pro_or_standalone") &&
    hasProAccess(actor, now)
  ) {
    return true;
  }

  return false;
}

interface OrderedLessonState {
  lesson: ICourseLesson;
  isUnlocked: boolean;
  isCompleted: boolean;
  progress: ICourseLessonProgress | null;
  practiceSubmitted: boolean;
  practiceExamPublished: boolean;
  practiceExamTitle?: string;
}

async function computeOrderedLessonStates(params: {
  course: Pick<ICourse, "_id" | "unlockMode">;
  chapters: ICourseChapter[];
  lessons: ICourseLesson[];
  actor?: CourseActor;
  hasCourseAccess: boolean;
}): Promise<OrderedLessonState[]> {
  const { course, chapters, lessons, actor, hasCourseAccess } = params;
  const chapterOrderMap = new Map(
    chapters.map((c) => [c._id.toString(), c.order ?? 0])
  );

  const sortedLessons = [...lessons].sort((a, b) => {
    const chA = chapterOrderMap.get(a.chapterId.toString()) ?? 0;
    const chB = chapterOrderMap.get(b.chapterId.toString()) ?? 0;
    if (chA !== chB) return chA - chB;
    return (a.order ?? 0) - (b.order ?? 0);
  });

  const practiceExamIds = Array.from(
    new Set(
      sortedLessons
        .map((l) => l.practiceExamId?.toString())
        .filter((id): id is string => Boolean(id))
    )
  );

  const [progressDocs, examDocs, submittedAttempts] = await Promise.all([
    actor
      ? CourseLessonProgressModel.find({
          userId: new mongoose.Types.ObjectId(actor.id),
          courseId: course._id,
        }).lean()
      : Promise.resolve([]),
    practiceExamIds.length > 0
      ? ExamModel.find({
          _id: { $in: practiceExamIds.map((id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("_id title status")
          .lean()
      : Promise.resolve([]),
    actor && practiceExamIds.length > 0
      ? AttemptModel.find({
          studentId: new mongoose.Types.ObjectId(actor.id),
          examId: { $in: practiceExamIds.map((id) => new mongoose.Types.ObjectId(id)) },
          status: { $in: ["submitted", "expired"] },
        })
          .select("examId")
          .lean()
      : Promise.resolve([]),
  ]);

  const progressByLessonId = new Map<string, ICourseLessonProgress>();
  for (const p of progressDocs as unknown as ICourseLessonProgress[]) {
    progressByLessonId.set(p.lessonId.toString(), p);
  }

  const examInfoById = new Map<string, { title?: string; isPublished: boolean }>();
  for (const ex of examDocs as unknown as Array<{
    _id: Types.ObjectId;
    title?: string;
    status?: string;
  }>) {
    examInfoById.set(ex._id.toString(), {
      title: ex.title,
      isPublished: ex.status === "published",
    });
  }

  const submittedExamIds = new Set(
    (submittedAttempts as unknown as Array<{ examId: Types.ObjectId }>).map((a) =>
      a.examId.toString()
    )
  );

  const staff = isStaffActor(actor);
  const states: OrderedLessonState[] = [];

  for (let i = 0; i < sortedLessons.length; i += 1) {
    const lesson = sortedLessons[i]!;
    const progress = progressByLessonId.get(lesson._id.toString()) ?? null;
    const examIdStr = lesson.practiceExamId?.toString();
    const examMeta = examIdStr ? examInfoById.get(examIdStr) : undefined;
    const practiceExamPublished = Boolean(examMeta?.isPublished);

    const videoThresholdPct = lesson.video?.completionThresholdPct ?? 80;
    const hasVideo = Boolean(lesson.video?.sourceUrl);
    const durationSec = lesson.video?.durationSec ?? 0;
    const videoMet = !hasVideo
      ? true
      : Boolean(progress?.videoCompleted) ||
        (durationSec > 0 &&
          ((progress?.maxWatchedSec ?? 0) / durationSec) * 100 >= videoThresholdPct);

    const practiceSubmitted = Boolean(progress?.practiceSubmitted) ||
      Boolean(examIdStr && submittedExamIds.has(examIdStr));
    const practiceMet =
      !lesson.requirePracticeSubmit ||
      !examIdStr ||
      !practiceExamPublished ||
      practiceSubmitted;

    const isCompleted = Boolean(progress?.completedAt) || (hasVideo ? videoMet && practiceMet : Boolean(progress?.completedAt));

    let isUnlocked = false;
    if (staff) {
      isUnlocked = true;
    } else if (lesson.isFreePreview) {
      isUnlocked = true;
    } else if (hasCourseAccess) {
      if (course.unlockMode === "free_order" || i === 0) {
        isUnlocked = true;
      } else {
        const prevState = states[i - 1]!;
        isUnlocked = prevState.isCompleted;
      }
    }

    states.push({
      lesson,
      isUnlocked,
      isCompleted,
      progress,
      practiceSubmitted,
      practiceExamPublished,
      practiceExamTitle: examMeta?.title,
    });
  }

  return states;
}

async function syncStudentCourseProgressFromStates(params: {
  courseId: Types.ObjectId;
  actor?: CourseActor;
  hasAccess: boolean;
  enrollment: ICourseEnrollment | null;
  states: OrderedLessonState[];
  completedLessonsCount: number;
  progressPct: number;
  now: Date;
}): Promise<void> {
  const {
    courseId,
    actor,
    hasAccess,
    enrollment,
    states,
    completedLessonsCount,
    progressPct,
    now,
  } = params;
  if (!hasAccess || actor?.role !== "student") {
    return;
  }

  const userId = new mongoose.Types.ObjectId(actor.id);
  const changedStates = states.filter(
    (state) =>
      state.practiceSubmitted &&
      (!state.progress?.practiceSubmitted ||
        (state.isCompleted && !state.progress?.completedAt))
  );
  if (changedStates.length > 0) {
    if (isModelMethodAvailable(CourseLessonProgressModel.bulkWrite)) {
      await CourseLessonProgressModel.bulkWrite(
        changedStates.map((state) => ({
          updateOne: {
            filter: { userId, lessonId: state.lesson._id },
            update: {
              $set: { practiceSubmitted: true },
              $setOnInsert: { courseId },
            },
            upsert: true,
          },
        }))
      );
    }
    const completedIds = changedStates
      .filter((state) => state.isCompleted && !state.progress?.completedAt)
      .map((state) => state.lesson._id);
    if (completedIds.length && isModelMethodAvailable(CourseLessonProgressModel.updateMany)) {
      await CourseLessonProgressModel.updateMany(
        { userId, lessonId: { $in: completedIds }, completedAt: null },
        { $set: { completedAt: now } }
      );
    }
  }

  if (
    enrollment &&
    isModelMethodAvailable(CourseEnrollmentModel.updateOne) &&
    ((enrollment.completedLessonsCount ?? 0) < completedLessonsCount ||
      (enrollment.progressPct ?? 0) < progressPct)
  ) {
    await CourseEnrollmentModel.updateOne(
      { _id: enrollment._id, status: "active" },
      { $max: { completedLessonsCount, progressPct } }
    );
  }
}

async function resolveCourseCovers(courses: ICourse[]) {
  const ids = courses.flatMap((course) =>
    course.coverMediaId ? [course.coverMediaId.toString()] : []
  );
  if (!ids.length) return new Map<string, string>();
  return resolveMediaUrlsByIds(ids).catch(() => new Map<string, string>());
}

export async function listPublishedCourses(
  query: ListPublicCoursesQuery,
  actor?: CourseActor
) {
  const filter: Record<string, unknown> = { status: "published" };
  if (query.skill) {
    filter.skills = query.skill;
  }
  if (query.accessModel) {
    filter.accessModel = query.accessModel;
  }
  if (query.search && query.search.trim().length > 0) {
    const rx = new RegExp(escapeRegExp(query.search.trim()), "i");
    filter.$or = [{ title: rx }, { subtitle: rx }, { levelTag: rx }];
  }

  const courses = (await CourseModel.find(filter)
    .sort({ sortOrder: 1, createdAt: -1 })
    .lean()) as unknown as ICourse[];

  const coverUrlMap = await resolveCourseCovers(courses);

  const enrollmentMap = new Map<string, ICourseEnrollment>();
  if (actor && courses.length > 0) {
    const enrollments = (await CourseEnrollmentModel.find({
      userId: new mongoose.Types.ObjectId(actor.id),
      courseId: { $in: courses.map((c) => c._id) },
    }).lean()) as unknown as ICourseEnrollment[];
    for (const en of enrollments) {
      enrollmentMap.set(en.courseId.toString(), en);
    }
  }

  // Batch-resolve resumeLesson titles without per-card N+1 detail queries
  const resumeLessonMap = new Map<string, { id: string; title: string }>();
  const lastLessonIds = Array.from(enrollmentMap.values())
    .map((en) => en.lastLessonId?.toString())
    .filter((id): id is string => Boolean(id && OBJECT_ID_REGEX.test(id)));
  const lessonTitleById = new Map<string, string>();
  if (lastLessonIds.length > 0 && isModelMethodAvailable(CourseLessonModel.find)) {
    const lastLessons = (await CourseLessonModel.find({
      _id: { $in: lastLessonIds.map((id) => new mongoose.Types.ObjectId(id)) },
      status: "published",
    })
      .select("_id title")
      .lean()) as unknown as Array<{ _id: Types.ObjectId; title: string }>;
    for (const l of lastLessons) {
      lessonTitleById.set(l._id.toString(), l.title);
    }
  }
  const coursesNeedingFirstLesson = courses
    .filter((c) => {
      const en = enrollmentMap.get(c._id.toString());
      if (!en) return false;
      const lid = en.lastLessonId?.toString();
      return !lid || !lessonTitleById.has(lid);
    })
    .map((c) => c._id);
  const firstLessonByCourseId = new Map<string, { id: string; title: string }>();
  if (
    coursesNeedingFirstLesson.length > 0 &&
    isModelMethodAvailable(CourseLessonModel.find)
  ) {
    const candidateLessons = (await CourseLessonModel.find({
      courseId: { $in: coursesNeedingFirstLesson },
      status: "published",
    })
      .select("_id courseId title order")
      .sort({ order: 1 })
      .lean()) as unknown as Array<{
      _id: Types.ObjectId;
      courseId: Types.ObjectId;
      title: string;
      order: number;
    }>;
    for (const l of candidateLessons) {
      const cid = l.courseId.toString();
      if (!firstLessonByCourseId.has(cid)) {
        firstLessonByCourseId.set(cid, { id: l._id.toString(), title: l.title });
      }
    }
  }
  for (const c of courses) {
    const cid = c._id.toString();
    const en = enrollmentMap.get(cid);
    if (!en) continue;
    const lid = en.lastLessonId?.toString();
    if (lid && lessonTitleById.has(lid)) {
      resumeLessonMap.set(cid, { id: lid, title: lessonTitleById.get(lid)! });
    } else if (firstLessonByCourseId.has(cid)) {
      resumeLessonMap.set(cid, firstLessonByCourseId.get(cid)!);
    }
  }

  const now = new Date();
  return courses.map((c) => {
    const enrollment = enrollmentMap.get(c._id.toString()) ?? null;
    const hasAccess = hasStudentCourseAccess(c, enrollment, actor, now);
    const resumeLesson =
      enrollment && hasAccess
        ? (resumeLessonMap.get(c._id.toString()) ?? null)
        : null;
    return {
      id: c._id.toString(),
      slug: c.slug,
      title: c.title,
      subtitle: c.subtitle ?? null,
      levelTag: c.levelTag ?? null,
      skills: c.skills ?? [],
      outcomes: c.outcomes ?? [],
      coverUrl: c.coverMediaId
        ? (coverUrlMap.get(c.coverMediaId.toString()) ?? null)
        : null,
      accessModel: c.accessModel,
      priceVnd: c.priceVnd ?? null,
      defaultDurationDays: c.defaultDurationDays ?? null,
      unlockMode: c.unlockMode,
      stats: c.stats ?? { enrolledCount: 0, lessonCount: 0, totalDurationSec: 0 },
      hasAccess,
      myEnrollment: enrollment
        ? {
            status: resolveEnrollmentDtoStatus(enrollment, now),
            source: enrollment.source,
            expiresAt: enrollment.expiresAt ?? null,
            completedLessonsCount: enrollment.completedLessonsCount ?? 0,
            progressPct: enrollment.progressPct ?? 0,
            lastLessonId: enrollment.lastLessonId?.toString() ?? null,
            resumeLesson,
          }
        : null,
    };
  });
}

export async function getCourseDetailBySlug(slug: string, actor?: CourseActor) {
  const normalizedSlug = slug.trim().toLowerCase();
  const course = (await CourseModel.findOne({ slug: normalizedSlug }).lean()) as
    | ICourse
    | null;

  if (!course) {
    throw new AppError(404, "COURSE_NOT_FOUND", "Không tìm thấy khóa học.");
  }

  const staff = isStaffActor(actor);
  if (course.status !== "published" && !staff) {
    throw new ForbiddenError("COURSE_NOT_PUBLISHED", "Khóa học chưa được xuất bản.");
  }

  const [chapters, lessons, enrollment, coverUrlMap] = await Promise.all([
    CourseChapterModel.find({ courseId: course._id }).sort({ order: 1 }).lean(),
    CourseLessonModel.find({
      courseId: course._id,
      ...(staff ? {} : { status: "published" }),
    })
      .sort({ order: 1 })
      .lean(),
    actor
      ? CourseEnrollmentModel.findOne({
          userId: new mongoose.Types.ObjectId(actor.id),
          courseId: course._id,
        }).lean()
      : Promise.resolve(null),
    course.coverMediaId
      ? resolveMediaUrlsByIds([course.coverMediaId.toString()]).catch(
          () => new Map<string, string>()
        )
      : Promise.resolve(new Map<string, string>()),
  ]);

  const typedChapters = chapters as unknown as ICourseChapter[];
  const typedLessons = lessons as unknown as ICourseLesson[];
  const typedEnrollment = enrollment as unknown as ICourseEnrollment | null;
  const now = new Date();
  const hasAccess = hasStudentCourseAccess(course, typedEnrollment, actor, now);

  const states = await computeOrderedLessonStates({
    course,
    chapters: typedChapters,
    lessons: typedLessons,
    actor,
    hasCourseAccess: hasAccess,
  });

  const computedCompletedCount = hasAccess
    ? states.filter((state) => state.isCompleted).length
    : 0;
  const computedProgressPct = hasAccess
    ? Math.round((computedCompletedCount / Math.max(1, states.length)) * 100)
    : 0;

  await syncStudentCourseProgressFromStates({
    courseId: course._id,
    actor,
    hasAccess,
    enrollment: typedEnrollment,
    states,
    completedLessonsCount: computedCompletedCount,
    progressPct: computedProgressPct,
    now,
  });

  const stateByLessonId = new Map(
    states.map((s) => [s.lesson._id.toString(), s])
  );

  const chaptersDto = typedChapters.map((ch) => {
    const chapterLessons = typedLessons
      .filter((l) => l.chapterId.toString() === ch._id.toString())
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((l) => {
        const st = stateByLessonId.get(l._id.toString());
        const isUnlocked = Boolean(st?.isUnlocked);
        const isLocked = !isUnlocked;

        return {
          id: l._id.toString(),
          chapterId: l.chapterId.toString(),
          title: l.title,
          order: l.order,
          isFreePreview: Boolean(l.isFreePreview),
          isLocked,
          isCompleted: Boolean(st?.isCompleted),
          requirePracticeSubmit: Boolean(l.requirePracticeSubmit),
          practiceExamId: l.practiceExamId?.toString() ?? null,
          video: l.video
            ? {
                provider: l.video.provider,
                durationSec: l.video.durationSec ?? null,
                completionThresholdPct: l.video.completionThresholdPct ?? 80,
                // Strip sourceUrl & videoId for locked/unauthorized lessons
                ...(isUnlocked
                  ? { sourceUrl: l.video.sourceUrl, videoId: l.video.videoId }
                  : {}),
              }
            : null,
          // Never leak raw mediaId on public/catalog responses; PDFs stream via /pdf/:docId
          documents: (l.documents ?? []).map((d) => ({
            id: d._id.toString(),
            title: d.title,
            category: d.category,
            pageCount: d.pageCount ?? null,
          })),
        };
      });

    return {
      id: ch._id.toString(),
      title: ch.title,
      summary: ch.summary ?? null,
      order: ch.order,
      lessons: chapterLessons,
    };
  });

  return {
    id: course._id.toString(),
    slug: course.slug,
    title: course.title,
    subtitle: course.subtitle ?? null,
    descriptionDoc: course.descriptionDoc ?? null,
    descriptionText: course.descriptionText ?? "",
    outcomes: course.outcomes ?? [],
    coverUrl: course.coverMediaId
      ? (coverUrlMap.get(course.coverMediaId.toString()) ?? null)
      : null,
    levelTag: course.levelTag ?? null,
    skills: course.skills ?? [],
    accessModel: course.accessModel,
    priceVnd: course.priceVnd ?? null,
    defaultDurationDays: course.defaultDurationDays ?? null,
    unlockMode: course.unlockMode,
    status: course.status,
    stats: course.stats ?? { enrolledCount: 0, lessonCount: 0, totalDurationSec: 0 },
    hasAccess,
    myEnrollment: typedEnrollment
      ? {
          status: resolveEnrollmentDtoStatus(typedEnrollment, now),
          source: typedEnrollment.source,
          expiresAt: typedEnrollment.expiresAt ?? null,
          completedLessonsCount: hasAccess
            ? computedCompletedCount
            : (typedEnrollment.completedLessonsCount ?? 0),
          progressPct: hasAccess
            ? computedProgressPct
            : (typedEnrollment.progressPct ?? 0),
          lastLessonId: typedEnrollment.lastLessonId?.toString() ?? null,
        }
      : null,
    chapters: chaptersDto,
  };
}

export async function enrollInCourse(slug: string, actor: CourseActor) {
  const normalizedSlug = slug.trim().toLowerCase();
  const course = (await CourseModel.findOne({ slug: normalizedSlug }).lean()) as
    | ICourse
    | null;
  if (!course) {
    throw new AppError(404, "COURSE_NOT_FOUND", "Không tìm thấy khóa học.");
  }
  if (course.status !== "published") {
    throw new ForbiddenError("COURSE_NOT_PUBLISHED", "Khóa học chưa được xuất bản.");
  }

  const now = new Date();
  const existing = (await CourseEnrollmentModel.findOne({
    userId: new mongoose.Types.ObjectId(actor.id),
    courseId: course._id,
  }).lean()) as ICourseEnrollment | null;

  if (existing?.status === "revoked") {
    throw new ForbiddenError("FORBIDDEN", "Quyền học khóa học này đã bị thu hồi.");
  }

  if (isEnrollmentCurrentlyActive(existing, actor, now)) {
    throw new ConflictError(
      "COURSE_ALREADY_ENROLLED",
      "Bạn đã ghi danh khóa học này rồi."
    );
  }

  if (course.accessModel === "standalone") {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Khóa học bán lẻ yêu cầu thanh toán VietQR hoặc được giáo viên cấp quyền."
    );
  }

  if (!hasProAccess(actor, now)) {
    throw new ForbiddenError(
      "PREMIUM_REQUIRED",
      "Khóa học này dành cho tài khoản PRO. Vui lòng nâng cấp để ghi danh."
    );
  }

  const expiresAt =
    course.defaultDurationDays && course.defaultDurationDays > 0
      ? addDays(now, course.defaultDurationDays)
      : null;

  let updated: ICourseEnrollment | null;
  if (!existing) {
    try {
      updated = await CourseEnrollmentModel.create({
        userId: new mongoose.Types.ObjectId(actor.id),
        courseId: course._id,
        status: "active",
        source: "pro",
        enrolledAt: now,
        expiresAt,
        completedLessonsCount: 0,
        progressPct: 0,
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new ConflictError(
          "COURSE_ALREADY_ENROLLED",
          "Bạn đã ghi danh khóa học này rồi."
        );
      }
      throw err;
    }
  } else {
    updated = await CourseEnrollmentModel.findOneAndUpdate(
      {
        _id: existing._id,
        $or: [
          { status: "expired" },
          { status: "active", expiresAt: { $ne: null, $lte: now } },
        ],
      },
      {
        $set: {
          status: "active",
          source: "pro",
          enrolledAt: now,
          expiresAt,
        },
      },
      { returnDocument: "after" }
    );
    if (!updated) {
      throw new ConflictError(
        "COURSE_ALREADY_ENROLLED",
        "Bạn đã ghi danh khóa học này rồi."
      );
    }
  }

  if (!existing || existing.status !== "active") {
    await CourseModel.updateOne(
      { _id: course._id },
      { $inc: { "stats.enrolledCount": 1 } }
    );
  }

  void notifyUser({
    userId: actor.id,
    type: "course_enrolled",
    title: "Ghi danh khóa học thành công",
    body: `Bạn đã ghi danh khóa học "${course.title}". Chúc bạn học tập hiệu quả!`,
    linkUrl: `/student/courses/${course.slug}`,
    metadata: { courseId: course._id.toString(), slug: course.slug },
  });

  return updated;
}

export async function resolveLessonAccessOrThrow(params: {
  slug: string;
  lessonId: string;
  actor?: CourseActor;
  requireAuthEvenOnPreview?: boolean;
}) {
  if (params.requireAuthEvenOnPreview && !params.actor) {
    throw new UnauthorizedError(
      "UNAUTHORIZED",
      "Vui lòng đăng nhập để truy cập bài học này."
    );
  }

  const normalizedSlug = params.slug.trim().toLowerCase();
  const course = (await CourseModel.findOne({ slug: normalizedSlug }).lean()) as
    | ICourse
    | null;
  if (!course) {
    throw new AppError(404, "COURSE_NOT_FOUND", "Không tìm thấy khóa học.");
  }

  const staff = isStaffActor(params.actor);
  if (course.status !== "published" && !staff) {
    throw new ForbiddenError("COURSE_NOT_PUBLISHED", "Khóa học chưa được xuất bản.");
  }

  const [chapters, lessons, enrollment] = await Promise.all([
    CourseChapterModel.find({ courseId: course._id }).sort({ order: 1 }).lean(),
    CourseLessonModel.find({
      courseId: course._id,
      ...(staff ? {} : { status: "published" }),
    })
      .sort({ order: 1 })
      .lean(),
    params.actor
      ? CourseEnrollmentModel.findOne({
          userId: new mongoose.Types.ObjectId(params.actor.id),
          courseId: course._id,
        }).lean()
      : Promise.resolve(null),
  ]);

  const typedChapters = chapters as unknown as ICourseChapter[];
  const typedLessons = lessons as unknown as ICourseLesson[];
  const typedEnrollment = enrollment as unknown as ICourseEnrollment | null;
  const hasAccess = hasStudentCourseAccess(course, typedEnrollment, params.actor);

  const states = await computeOrderedLessonStates({
    course,
    chapters: typedChapters,
    lessons: typedLessons,
    actor: params.actor,
    hasCourseAccess: hasAccess,
  });

  const idx = states.findIndex((s) => s.lesson._id.toString() === params.lessonId);
  if (idx < 0) {
    throw new AppError(404, "COURSE_LESSON_NOT_FOUND", "Không tìm thấy bài học.");
  }

  const targetState = states[idx]!;
  if (!targetState.lesson.isFreePreview && !staff) {
    if (!params.actor) {
      throw new UnauthorizedError(
        "UNAUTHORIZED",
        "Vui lòng đăng nhập để xem bài học này."
      );
    }
    if (!hasAccess) {
      if (course.accessModel === "pro_included") {
        throw new ForbiddenError(
          "PREMIUM_REQUIRED",
          "Khóa học này yêu cầu tài khoản PRO."
        );
      }
      throw new ForbiddenError(
        "COURSE_NOT_ENROLLED",
        "Bạn chưa ghi danh hoặc quyền truy cập khóa học đã hết hạn."
      );
    }
    if (!targetState.isUnlocked) {
      throw new ForbiddenError(
        "COURSE_LESSON_LOCKED",
        "Vui lòng hoàn thành bài học trước đó để mở khóa bài học này."
      );
    }
  }

  return {
    course,
    chapters: typedChapters,
    enrollment: typedEnrollment,
    hasAccess,
    states,
    targetIndex: idx,
    targetState,
  };
}

export async function isStudentCourseLessonUnlocked(
  courseId: string | Types.ObjectId,
  lessonId: string | Types.ObjectId,
  userId: string,
  actor?: CourseActor,
  preloaded?: {
    course?: Pick<ICourse, "_id" | "accessModel" | "unlockMode" | "status">;
    lesson?: Pick<ICourseLesson, "_id" | "courseId" | "isFreePreview" | "status">;
    enrollment?: Pick<ICourseEnrollment, "status" | "expiresAt" | "source"> | null;
  }
): Promise<boolean> {
  const effectiveActor: CourseActor = actor ?? { id: userId, role: "student" };
  if (isStaffActor(effectiveActor)) {
    return true;
  }

  const courseObjId =
    typeof courseId === "string" ? new mongoose.Types.ObjectId(courseId) : courseId;
  const lessonObjId =
    typeof lessonId === "string" ? new mongoose.Types.ObjectId(lessonId) : lessonId;

  const course =
    preloaded?.course ??
    ((await CourseModel.findById(courseObjId).lean()) as ICourse | null);
  if (!course || course.status !== "published") {
    return false;
  }

  const lesson =
    preloaded?.lesson ??
    ((await CourseLessonModel.findOne({
      _id: lessonObjId,
      courseId: course._id,
      status: "published",
    }).lean()) as ICourseLesson | null);
  if (!lesson || lesson.status !== "published") {
    return false;
  }

  if (lesson.isFreePreview) {
    return true;
  }

  const enrollment =
    preloaded && "enrollment" in preloaded
      ? preloaded.enrollment
      : ((await CourseEnrollmentModel.findOne({
          userId: new mongoose.Types.ObjectId(userId),
          courseId: course._id,
        }).lean()) as ICourseEnrollment | null);

  const hasAccess = hasStudentCourseAccess(course, enrollment, effectiveActor);
  if (!hasAccess) {
    return false;
  }

  if (course.unlockMode !== "sequential") {
    return true;
  }

  const [chapters, lessons] = await Promise.all([
    CourseChapterModel.find({ courseId: course._id }).sort({ order: 1 }).lean(),
    CourseLessonModel.find({ courseId: course._id, status: "published" })
      .sort({ order: 1 })
      .lean(),
  ]);

  const states = await computeOrderedLessonStates({
    course,
    chapters: chapters as unknown as ICourseChapter[],
    lessons: lessons as unknown as ICourseLesson[],
    actor: effectiveActor,
    hasCourseAccess: hasAccess,
  });

  const targetState = states.find(
    (s) => s.lesson._id.toString() === lessonObjId.toString()
  );
  return Boolean(targetState?.isUnlocked);
}

export async function getCourseLessonDetail(
  slug: string,
  lessonId: string,
  actor?: CourseActor
) {
  const resolved = await resolveLessonAccessOrThrow({
    slug,
    lessonId,
    actor,
  });

  const { course, chapters, enrollment, hasAccess, states, targetIndex, targetState } =
    resolved;
  const lesson = targetState.lesson;
  const prevLesson = targetIndex > 0 ? states[targetIndex - 1]!.lesson : null;
  const nextLesson =
    targetIndex < states.length - 1 ? states[targetIndex + 1]!.lesson : null;
  const completedLessonsCount = hasAccess ? states.filter((state) => state.isCompleted).length : 0;
  const progressPct = Math.round((completedLessonsCount / Math.max(1, states.length)) * 100);
  const now = new Date();
  const completedAt = targetState.progress?.completedAt ?? (hasAccess && targetState.isCompleted ? now : null);

  await syncStudentCourseProgressFromStates({
    courseId: course._id,
    actor,
    hasAccess,
    enrollment,
    states,
    completedLessonsCount,
    progressPct,
    now,
  });

  const discussionCount =
    actor && isModelMethodAvailable(DiscussionCommentModel.countDocuments)
      ? await DiscussionCommentModel.countDocuments({
          courseLessonId: lesson._id,
          rootId: null,
          status: "visible",
        }).catch(() => 0)
      : 0;

  return {
    course: {
      id: course._id.toString(),
      slug: course.slug,
      title: course.title,
      unlockMode: course.unlockMode,
      accessModel: course.accessModel,
      hasAccess,
      progressPct,
      completedLessonsCount,
    },
    discussionCount,
    lesson: {
      id: lesson._id.toString(),
      courseId: lesson.courseId.toString(),
      chapterId: lesson.chapterId.toString(),
      title: lesson.title,
      order: lesson.order,
      isFreePreview: Boolean(lesson.isFreePreview),
      video: lesson.video
        ? {
            provider: lesson.video.provider,
            sourceUrl: lesson.video.sourceUrl,
            videoId: lesson.video.videoId,
            durationSec: lesson.video.durationSec ?? null,
            completionThresholdPct: lesson.video.completionThresholdPct ?? 80,
          }
        : null,
      documents: (lesson.documents ?? []).map((doc) => ({
        id: doc._id.toString(),
        title: doc.title,
        category: doc.category,
        pageCount: doc.pageCount ?? null,
      })),
      practiceExam: lesson.practiceExamId
        ? {
            id: lesson.practiceExamId.toString(),
            title: targetState.practiceExamTitle ?? "Bài thực hành",
            isPublished: targetState.practiceExamPublished,
            requirePracticeSubmit: Boolean(lesson.requirePracticeSubmit),
          }
        : null,
      summaryDoc: lesson.summaryDoc ?? null,
      summaryText: lesson.summaryText ?? null,
    },
    progress: targetState.progress || (hasAccess && targetState.practiceSubmitted)
      ? {
          watchedSec: targetState.progress?.watchedSec ?? 0,
          maxWatchedSec: targetState.progress?.maxWatchedSec ?? 0,
          videoCompleted: Boolean(targetState.progress?.videoCompleted),
          practiceSubmitted: targetState.practiceSubmitted,
          personalNote: targetState.progress?.personalNote ?? "",
          completedAt,
        }
      : null,
    prevLessonId: prevLesson ? prevLesson._id.toString() : null,
    nextLessonId: nextLesson ? nextLesson._id.toString() : null,
    chapters: chapters.map((ch) => ({
      id: ch._id.toString(),
      title: ch.title,
      order: ch.order,
      lessons: states
        .filter((s) => s.lesson.chapterId.toString() === ch._id.toString())
        .map((s) => ({
          id: s.lesson._id.toString(),
          title: s.lesson.title,
          order: s.lesson.order,
          isFreePreview: Boolean(s.lesson.isFreePreview),
          isLocked: !s.isUnlocked,
          isCompleted: s.isCompleted,
          durationSec: s.lesson.video?.durationSec ?? null,
        })),
    })),
  };
}

export async function updateLessonProgress(
  slug: string,
  lessonId: string,
  body: UpdateLessonProgressBody,
  actor: CourseActor
) {
  const resolved = await resolveLessonAccessOrThrow({
    slug,
    lessonId,
    actor,
  });

  const staff = isStaffActor(actor);
  if (!resolved.hasAccess && !staff) {
    if (resolved.course.accessModel === "pro_included") {
      throw new ForbiddenError(
        "PREMIUM_REQUIRED",
        "Khóa học này yêu cầu tài khoản PRO."
      );
    }
    throw new ForbiddenError(
      "COURSE_NOT_ENROLLED",
      "Bạn chưa ghi danh hoặc quyền truy cập khóa học đã hết hạn."
    );
  }

  const { course, enrollment, states, targetState } = resolved;
  const lesson = targetState.lesson;
  const userObjId = new mongoose.Types.ObjectId(actor.id);

  const existing = (await CourseLessonProgressModel.findOne({
    userId: userObjId,
    lessonId: lesson._id,
  }).lean()) as ICourseLessonProgress | null;

  const watchedSec =
    body.watchedSec !== undefined
      ? Math.max(0, body.watchedSec)
      : (existing?.watchedSec ?? 0);
  const maxWatchedSec = Math.max(existing?.maxWatchedSec ?? 0, watchedSec);

  const hasVideo = Boolean(lesson.video?.sourceUrl);
  const durationSec = lesson.video?.durationSec ?? 0;
  const thresholdPct = lesson.video?.completionThresholdPct ?? 80;
  const videoReachedThreshold =
    hasVideo && durationSec > 0 && (maxWatchedSec / durationSec) * 100 >= thresholdPct;

  const requiresVideoThreshold = hasVideo && durationSec > 0;
  const videoCompleted = requiresVideoThreshold
    ? Boolean(existing?.videoCompleted) || videoReachedThreshold
    : Boolean(existing?.videoCompleted) ||
      Boolean(body.videoCompleted) ||
      videoReachedThreshold ||
      (!hasVideo && Boolean(body.markCompleted));

  let practiceSubmitted = Boolean(existing?.practiceSubmitted);
  if (!practiceSubmitted && lesson.practiceExamId && targetState.practiceExamPublished) {
    const attemptExists = await AttemptModel.find({
      studentId: userObjId,
      examId: lesson.practiceExamId,
      status: { $in: ["submitted", "expired"] },
    })
      .select("_id")
      .lean();
    practiceSubmitted = attemptExists.length > 0;
  }

  const practiceRequirementMet =
    !lesson.requirePracticeSubmit ||
    !lesson.practiceExamId ||
    !targetState.practiceExamPublished ||
    practiceSubmitted;

  const now = new Date();
  const canMarkCompleted = !requiresVideoThreshold || videoCompleted;
  const shouldMarkCompleted =
    Boolean(existing?.completedAt) ||
    (videoCompleted && practiceRequirementMet) ||
    (Boolean(body.markCompleted) && canMarkCompleted && practiceRequirementMet);
  const completedAt = existing?.completedAt ?? (shouldMarkCompleted ? now : null);

  const setFields: Record<string, unknown> = {
    courseId: course._id,
    watchedSec,
  };
  const setOnInsertFields: Record<string, unknown> = {};
  if (videoCompleted) {
    setFields.videoCompleted = true;
  } else {
    setOnInsertFields.videoCompleted = false;
  }
  if (practiceSubmitted) {
    setFields.practiceSubmitted = true;
  } else {
    setOnInsertFields.practiceSubmitted = false;
  }
  if (completedAt) {
    if (!existing?.completedAt) {
      setFields.completedAt = completedAt;
    }
  } else {
    setOnInsertFields.completedAt = null;
  }

  const unsetFields: Record<string, 1> = {};

  if (body.personalNote === null) {
    unsetFields.personalNote = 1;
  } else if (body.personalNote !== undefined) {
    setFields.personalNote = body.personalNote;
  }

  const updatedProgress = await CourseLessonProgressModel.findOneAndUpdate(
    { userId: userObjId, lessonId: lesson._id },
    {
      $set: setFields,
      $max: { maxWatchedSec: watchedSec },
      ...(Object.keys(setOnInsertFields).length > 0
        ? { $setOnInsert: setOnInsertFields }
        : {}),
      ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {}),
    },
    { upsert: true, returnDocument: "after" }
  );

  const completedCount = await CourseLessonProgressModel.countDocuments({
    userId: userObjId,
    courseId: course._id,
    completedAt: { $ne: null },
  });
  const totalPublishedLessons = Math.max(1, states.length);
  const progressPct = Math.min(
    100,
    Math.round((completedCount / totalPublishedLessons) * 100)
  );

  let resolvedCompletedCount = completedCount;
  let resolvedProgressPct = progressPct;

  if (!staff) {
    const enrollmentSource =
      enrollment?.source ?? (course.accessModel === "standalone" ? "admin" : "pro");
    const updatedEnrollment = await CourseEnrollmentModel.findOneAndUpdate(
      { userId: userObjId, courseId: course._id },
      {
        $set: {
          lastLessonId: lesson._id,
          lastAccessedAt: now,
        },
        $max: {
          completedLessonsCount: completedCount,
          progressPct,
        },
        $setOnInsert: {
          status: "active",
          source: enrollmentSource,
          enrolledAt: now,
          expiresAt: null,
        },
      },
      { upsert: true, returnDocument: "after" }
    );

    resolvedCompletedCount =
      updatedEnrollment?.completedLessonsCount ?? completedCount;
    resolvedProgressPct = updatedEnrollment?.progressPct ?? progressPct;
  }

  return {
    progress: {
      watchedSec: updatedProgress.watchedSec,
      maxWatchedSec: updatedProgress.maxWatchedSec,
      videoCompleted: updatedProgress.videoCompleted,
      practiceSubmitted: updatedProgress.practiceSubmitted,
      personalNote: updatedProgress.personalNote ?? "",
      completedAt: updatedProgress.completedAt ?? null,
    },
    completedLessonsCount: resolvedCompletedCount,
    enrollmentProgressPct: resolvedProgressPct,
  };
}

// ---------- Teacher / Admin Course Builder ----------

async function assertTeacherCanManageCourse(
  courseId: string,
  actor: CourseActor
): Promise<ICourse> {
  const course = await CourseModel.findById(courseId).lean();
  if (!course) {
    throw new AppError(404, "COURSE_NOT_FOUND", "Không tìm thấy khóa học.");
  }
  const typed = course as unknown as ICourse;
  if (actor.role !== "admin" && typed.createdBy.toString() !== actor.id) {
    throw new ForbiddenError("FORBIDDEN", "Bạn không có quyền quản lý khóa học này.");
  }
  return typed;
}

export async function recalculateCourseStats(courseId: Types.ObjectId | string) {
  const courseObjId =
    typeof courseId === "string" ? new mongoose.Types.ObjectId(courseId) : courseId;
  const lessons = (await CourseLessonModel.find({
    courseId: courseObjId,
    status: "published",
  })
    .select("video.durationSec")
    .lean()) as unknown as Array<{ video?: { durationSec?: number } }>;

  const lessonCount = lessons.length;
  const totalDurationSec = lessons.reduce(
    (sum, l) => sum + (l.video?.durationSec ?? 0),
    0
  );

  await CourseModel.updateOne(
    { _id: courseObjId },
    {
      $set: {
        "stats.lessonCount": lessonCount,
        "stats.totalDurationSec": totalDurationSec,
      },
    }
  );
}

export async function listTeacherCourses(actor: CourseActor) {
  const filter: Record<string, unknown> =
    actor.role === "admin"
      ? {}
      : { createdBy: new mongoose.Types.ObjectId(actor.id) };

  const courses = (await CourseModel.find(filter)
    .sort({ sortOrder: 1, updatedAt: -1 })
    .lean()) as unknown as ICourse[];

  const coverUrlMap = await resolveCourseCovers(courses);
  const courseIds = courses.map((c) => c._id);
  const insightsByCourseId = new Map<
    string,
    {
      activeEnrolledCount: number
      avgProgressPct: number
      zeroProgressCount: number
      stale14dCount: number
      unansweredQaCount: number
    }
  >();

  if (courseIds.length > 0 && isModelMethodAvailable(CourseEnrollmentModel.aggregate)) {
    const staleCutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const enrollmentRows = (await CourseEnrollmentModel.aggregate([
      {
        $match: {
          courseId: { $in: courseIds },
          status: "active",
        },
      },
      {
        $group: {
          _id: "$courseId",
          activeEnrolledCount: { $sum: 1 },
          avgProgressPct: { $avg: { $ifNull: ["$progressPct", 0] } },
          zeroProgressCount: {
            $sum: { $cond: [{ $eq: [{ $ifNull: ["$progressPct", 0] }, 0] }, 1, 0] },
          },
          stale14dCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $lt: [{ $ifNull: ["$progressPct", 0] }, 100] },
                    {
                      $lt: [
                        { $ifNull: ["$lastAccessedAt", "$enrolledAt"] },
                        staleCutoff,
                      ],
                    },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]).catch(() => [])) as Array<{
      _id: Types.ObjectId
      activeEnrolledCount: number
      avgProgressPct: number
      zeroProgressCount: number
      stale14dCount: number
    }>;

    for (const row of enrollmentRows) {
      insightsByCourseId.set(row._id.toString(), {
        activeEnrolledCount: row.activeEnrolledCount ?? 0,
        avgProgressPct: Math.round(row.avgProgressPct ?? 0),
        zeroProgressCount: row.zeroProgressCount ?? 0,
        stale14dCount: row.stale14dCount ?? 0,
        unansweredQaCount: 0,
      });
    }
  }

  if (
    courseIds.length > 0 &&
    isModelMethodAvailable(CourseLessonModel.find) &&
    isModelMethodAvailable(DiscussionCommentModel.aggregate)
  ) {
    const lessons = (await CourseLessonModel.find({
      courseId: { $in: courseIds },
    })
      .select("_id courseId")
      .lean()
      .catch(() => [])) as unknown as Array<{ _id: Types.ObjectId; courseId: Types.ObjectId }>;
    const courseIdByLessonId = new Map<string, string>();
    for (const l of lessons) {
      courseIdByLessonId.set(l._id.toString(), l.courseId.toString());
    }
    const lessonIds = lessons.map((l) => l._id);
    if (lessonIds.length > 0) {
      const qaRows = (await DiscussionCommentModel.aggregate([
        {
          $match: {
            courseLessonId: { $in: lessonIds },
            rootId: null,
            authorRole: "student",
            status: "visible",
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
        { $group: { _id: "$courseLessonId", count: { $sum: 1 } } },
      ]).catch(() => [])) as Array<{ _id: Types.ObjectId; count: number }>;

      for (const row of qaRows) {
        const cid = courseIdByLessonId.get(row._id.toString());
        if (!cid) continue;
        const current = insightsByCourseId.get(cid) ?? {
          activeEnrolledCount: 0,
          avgProgressPct: 0,
          zeroProgressCount: 0,
          stale14dCount: 0,
          unansweredQaCount: 0,
        };
        current.unansweredQaCount += row.count ?? 0;
        insightsByCourseId.set(cid, current);
      }
    }
  }

  return courses.map((c) => {
    const cid = c._id.toString();
    return {
      id: cid,
      coverUrl: c.coverMediaId ? (coverUrlMap.get(c.coverMediaId.toString()) ?? null) : null,
      slug: c.slug,
      title: c.title,
      subtitle: c.subtitle ?? null,
      levelTag: c.levelTag ?? null,
      skills: c.skills ?? [],
      accessModel: c.accessModel,
      priceVnd: c.priceVnd ?? null,
      defaultDurationDays: c.defaultDurationDays ?? null,
      unlockMode: c.unlockMode,
      status: c.status,
      stats: c.stats ?? { enrolledCount: 0, lessonCount: 0, totalDurationSec: 0 },
      insights: insightsByCourseId.get(cid) ?? {
        activeEnrolledCount: 0,
        avgProgressPct: 0,
        zeroProgressCount: 0,
        stale14dCount: 0,
        unansweredQaCount: 0,
      },
      sortOrder: c.sortOrder ?? 0,
      createdBy: c.createdBy.toString(),
      updatedAt: c.updatedAt,
    };
  });
}

export async function createTeacherCourse(
  body: CreateCourseBody,
  actor: CourseActor
) {
  const normalizedSlug = body.slug.trim().toLowerCase();
  const slugConflict = await CourseModel.exists({ slug: normalizedSlug });
  if (slugConflict) {
    throw new ConflictError("COURSE_SLUG_CONFLICT", "Slug khóa học đã tồn tại.");
  }

  try {
    const course = await CourseModel.create({
      slug: normalizedSlug,
      title: body.title,
      ...(body.subtitle ? { subtitle: body.subtitle } : {}),
      ...(body.descriptionDoc ? { descriptionDoc: body.descriptionDoc } : {}),
      richMediaIds: collectRichDocMediaIds(body.descriptionDoc),
      descriptionText: body.descriptionText ?? "",
      outcomes: body.outcomes ?? [],
      ...(body.coverMediaId
        ? { coverMediaId: new mongoose.Types.ObjectId(body.coverMediaId) }
        : {}),
      ...(body.levelTag ? { levelTag: body.levelTag } : {}),
      skills: body.skills ?? [],
      accessModel: body.accessModel,
      ...(body.priceVnd !== undefined && body.priceVnd !== null
        ? { priceVnd: body.priceVnd }
        : {}),
      defaultDurationDays:
        body.defaultDurationDays === undefined ? 180 : body.defaultDurationDays,
      unlockMode: body.unlockMode,
      status: body.status,
      sortOrder: body.sortOrder ?? 0,
      createdBy: new mongoose.Types.ObjectId(actor.id),
    });
    return course;
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new ConflictError("COURSE_SLUG_CONFLICT", "Slug khóa học đã tồn tại.");
    }
    throw err;
  }
}

export async function getTeacherCourseDetail(
  courseId: string,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const [chapters, lessons, coverUrlMap] = await Promise.all([
    CourseChapterModel.find({ courseId: course._id }).sort({ order: 1 }).lean(),
    CourseLessonModel.find({ courseId: course._id }).sort({ order: 1 }).lean(),
    course.coverMediaId
      ? resolveMediaUrlsByIds([course.coverMediaId.toString()]).catch(
          () => new Map<string, string>()
        )
      : Promise.resolve(new Map<string, string>()),
  ]);

  const typedLessons = lessons as unknown as ICourseLesson[];
  const practiceExamIds = Array.from(
    new Set(
      typedLessons
        .map((l) => l.practiceExamId?.toString())
        .filter((id): id is string => Boolean(id && OBJECT_ID_REGEX.test(id)))
    )
  );
  const practiceExamTitleMap = new Map<string, string>();
  if (practiceExamIds.length > 0 && isModelMethodAvailable(ExamModel.find)) {
    const exams = (await ExamModel.find({
      _id: { $in: practiceExamIds.map((id) => new mongoose.Types.ObjectId(id)) },
    })
      .select("_id title")
      .lean()) as unknown as Array<{ _id: Types.ObjectId; title: string }>;
    for (const ex of exams) {
      practiceExamTitleMap.set(ex._id.toString(), ex.title);
    }
  }

  return {
    id: course._id.toString(),
    slug: course.slug,
    title: course.title,
    subtitle: course.subtitle ?? null,
    descriptionDoc: course.descriptionDoc ?? null,
    descriptionText: course.descriptionText ?? "",
    outcomes: course.outcomes ?? [],
    coverMediaId: course.coverMediaId?.toString() ?? null,
    coverUrl: course.coverMediaId
      ? (coverUrlMap.get(course.coverMediaId.toString()) ?? null)
      : null,
    levelTag: course.levelTag ?? null,
    skills: course.skills ?? [],
    accessModel: course.accessModel,
    priceVnd: course.priceVnd ?? null,
    defaultDurationDays: course.defaultDurationDays ?? null,
    unlockMode: course.unlockMode,
    status: course.status,
    stats: course.stats ?? { enrolledCount: 0, lessonCount: 0, totalDurationSec: 0 },
    sortOrder: course.sortOrder ?? 0,
    chapters: (chapters as unknown as ICourseChapter[]).map((ch) => ({
      id: ch._id.toString(),
      title: ch.title,
      summary: ch.summary ?? null,
      order: ch.order,
      lessons: typedLessons
        .filter((l) => l.chapterId.toString() === ch._id.toString())
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        .map((l) => ({
          id: l._id.toString(),
          chapterId: l.chapterId.toString(),
          title: l.title,
          order: l.order,
          isFreePreview: l.isFreePreview,
          video: l.video ?? null,
          documents: (l.documents ?? []).map((d) => ({
            id: d._id.toString(),
            title: d.title,
            category: d.category,
            mediaId: d.mediaId.toString(),
            pageCount: d.pageCount ?? null,
          })),
          practiceExamId: l.practiceExamId?.toString() ?? null,
          practiceExamTitle: l.practiceExamId
            ? (practiceExamTitleMap.get(l.practiceExamId.toString()) ?? null)
            : null,
          requirePracticeSubmit: l.requirePracticeSubmit,
          summaryDoc: l.summaryDoc ?? null,
          summaryText: l.summaryText ?? null,
          status: l.status,
        })),
    })),
  };
}

export async function updateTeacherCourse(
  courseId: string,
  body: UpdateCourseBody,
  actor: CourseActor
) {
  await assertTeacherCanManageCourse(courseId, actor);

  const setFields: Record<string, unknown> = {};
  const unsetFields: Record<string, 1> = {};

  if (body.slug !== undefined) setFields.slug = body.slug.trim().toLowerCase();
  if (body.title !== undefined) setFields.title = body.title;
  if (body.subtitle === null) unsetFields.subtitle = 1;
  else if (body.subtitle !== undefined) setFields.subtitle = body.subtitle;
  if (body.descriptionDoc === null) unsetFields.descriptionDoc = 1;
  else if (body.descriptionDoc !== undefined) setFields.descriptionDoc = body.descriptionDoc;
  if (body.descriptionDoc !== undefined) setFields.richMediaIds = collectRichDocMediaIds(body.descriptionDoc);
  if (body.descriptionText !== undefined) setFields.descriptionText = body.descriptionText;
  if (body.outcomes !== undefined) setFields.outcomes = body.outcomes;
  if (body.coverMediaId === null) unsetFields.coverMediaId = 1;
  else if (body.coverMediaId !== undefined) {
    setFields.coverMediaId = new mongoose.Types.ObjectId(body.coverMediaId);
  }
  if (body.levelTag === null) unsetFields.levelTag = 1;
  else if (body.levelTag !== undefined) setFields.levelTag = body.levelTag;
  if (body.skills !== undefined) setFields.skills = body.skills;
  if (body.accessModel !== undefined) setFields.accessModel = body.accessModel;
  if (body.priceVnd === null) unsetFields.priceVnd = 1;
  else if (body.priceVnd !== undefined) setFields.priceVnd = body.priceVnd;
  if (body.defaultDurationDays !== undefined) {
    setFields.defaultDurationDays = body.defaultDurationDays;
  }
  if (body.unlockMode !== undefined) setFields.unlockMode = body.unlockMode;
  if (body.status !== undefined) setFields.status = body.status;
  if (body.sortOrder !== undefined) setFields.sortOrder = body.sortOrder;

  const updateOp: Record<string, unknown> = {};
  if (Object.keys(setFields).length > 0) updateOp.$set = setFields;
  if (Object.keys(unsetFields).length > 0) updateOp.$unset = unsetFields;

  try {
    const updated = await CourseModel.findByIdAndUpdate(courseId, updateOp, {
      returnDocument: "after",
      runValidators: true,
    }).lean();
    if (!updated) {
      throw new AppError(404, "COURSE_NOT_FOUND", "Không tìm thấy khóa học.");
    }
    return updated;
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new ConflictError("COURSE_SLUG_CONFLICT", "Slug khóa học đã tồn tại.");
    }
    throw err;
  }
}

export async function deleteTeacherCourse(courseId: string, actor: CourseActor) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const enrollmentExists = await CourseEnrollmentModel.exists({ courseId: course._id });
  if (enrollmentExists) {
    await CourseModel.updateOne(
      { _id: course._id },
      { $set: { status: "archived" } }
    );
    return { archived: true, deleted: false };
  }

  await Promise.all([
    CourseLessonModel.deleteMany({ courseId: course._id }),
    CourseChapterModel.deleteMany({ courseId: course._id }),
    CourseModel.deleteOne({ _id: course._id }),
  ]);
  return { archived: false, deleted: true };
}

export async function createChapter(
  courseId: string,
  body: CreateChapterBody,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const order =
    body.order ?? (await CourseChapterModel.countDocuments({ courseId: course._id }));
  return CourseChapterModel.create({
    courseId: course._id,
    title: body.title,
    ...(body.summary ? { summary: body.summary } : {}),
    order,
  });
}

export async function updateChapter(
  courseId: string,
  chapterId: string,
  body: UpdateChapterBody,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const setFields: Record<string, unknown> = {};
  const unsetFields: Record<string, 1> = {};
  if (body.title !== undefined) setFields.title = body.title;
  if (body.summary === null) unsetFields.summary = 1;
  else if (body.summary !== undefined) setFields.summary = body.summary;
  if (body.order !== undefined) setFields.order = body.order;

  const updateOp: Record<string, unknown> = {};
  if (Object.keys(setFields).length > 0) updateOp.$set = setFields;
  if (Object.keys(unsetFields).length > 0) updateOp.$unset = unsetFields;

  const updated = await CourseChapterModel.findOneAndUpdate(
    { _id: chapterId, courseId: course._id },
    updateOp,
    { returnDocument: "after", runValidators: true }
  ).lean();
  if (!updated) {
    throw new NotFoundError("Chương học không tồn tại.");
  }
  return updated;
}

export async function deleteChapter(
  courseId: string,
  chapterId: string,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const deleted = await CourseChapterModel.findOneAndDelete({
    _id: chapterId,
    courseId: course._id,
  });
  if (!deleted) {
    throw new NotFoundError("Chương học không tồn tại.");
  }
  await CourseLessonModel.deleteMany({ courseId: course._id, chapterId: deleted._id });
  await recalculateCourseStats(course._id);
  return { deleted: true };
}

export async function reorderChapters(
  courseId: string,
  chapterIds: string[],
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  await Promise.all(
    chapterIds.map((id, idx) =>
      CourseChapterModel.updateOne(
        { _id: new mongoose.Types.ObjectId(id), courseId: course._id },
        { $set: { order: idx } }
      )
    )
  );
  return { reordered: chapterIds.length };
}

function normalizeLessonVideoInput(
  video: CreateLessonBody["video"] | UpdateLessonBody["video"]
) {
  if (!video) return undefined;
  const parsed = parseCourseVideoUrl(video.sourceUrl);
  if (video.provider && video.provider !== parsed.provider) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Nhà cung cấp video không khớp với đường dẫn video."
    );
  }
  return {
    provider: parsed.provider,
    sourceUrl: video.sourceUrl.trim(),
    videoId: video.videoId?.trim() || parsed.videoId,
    ...(video.durationSec !== undefined ? { durationSec: video.durationSec } : {}),
    completionThresholdPct: video.completionThresholdPct ?? 80,
  };
}

async function assertValidCoursePdfDocuments(
  mediaIds: string[],
  actor: CourseActor
): Promise<void> {
  const uniqueIds = [...new Set(mediaIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const docs = (await MediaModel.find({ _id: { $in: uniqueIds } })
    .select("_id status type mimeType uploadedBy")
    .lean()) as Array<{
    _id: Types.ObjectId;
    status?: string;
    type?: string;
    mimeType?: string;
    uploadedBy?: Types.ObjectId;
  }>;

  const byId = new Map(docs.map((m) => [m._id.toString(), m]));
  for (const mediaId of uniqueIds) {
    const media = byId.get(mediaId);
    if (
      !media ||
      media.status !== "confirmed" ||
      media.type !== "document" ||
      media.mimeType !== "application/pdf"
    ) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Tài liệu bài học phải là tệp PDF hợp lệ đã xác nhận tải lên."
      );
    }
    if (
      actor.role !== "admin" &&
      media.uploadedBy?.toString() !== actor.id
    ) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Bạn không có quyền sử dụng tệp tài liệu PDF này."
      );
    }
  }
}

export async function createLesson(
  courseId: string,
  body: CreateLessonBody,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const chapter = await CourseChapterModel.findOne({
    _id: body.chapterId,
    courseId: course._id,
  }).lean();
  if (!chapter) {
    throw new NotFoundError("Chương học không tồn tại trong khóa học này.");
  }

  const order =
    body.order ??
    (await CourseLessonModel.countDocuments({
      courseId: course._id,
      chapterId: body.chapterId,
    }));

  const normalizedVideo = normalizeLessonVideoInput(body.video);
  if (body.documents && body.documents.length > 0) {
    await assertValidCoursePdfDocuments(
      body.documents.map((doc) => doc.mediaId),
      actor
    );
  }
  const lesson = await CourseLessonModel.create({
    courseId: course._id,
    chapterId: new mongoose.Types.ObjectId(body.chapterId),
    title: body.title,
    order,
    isFreePreview: Boolean(body.isFreePreview),
    ...(normalizedVideo ? { video: normalizedVideo } : {}),
    documents: (body.documents ?? []).map((doc) => ({
      ...(doc._id ? { _id: new mongoose.Types.ObjectId(doc._id) } : {}),
      title: doc.title,
      category: doc.category,
      mediaId: new mongoose.Types.ObjectId(doc.mediaId),
      ...(doc.pageCount !== undefined ? { pageCount: doc.pageCount } : {}),
    })),
    ...(body.practiceExamId
      ? { practiceExamId: new mongoose.Types.ObjectId(body.practiceExamId) }
      : {}),
    requirePracticeSubmit: Boolean(body.requirePracticeSubmit),
    ...(body.summaryDoc ? { summaryDoc: body.summaryDoc } : {}),
    richMediaIds: collectRichDocMediaIds(body.summaryDoc),
    ...(body.summaryText ? { summaryText: body.summaryText } : {}),
    status: body.status ?? "published",
  });

  await recalculateCourseStats(course._id);
  return lesson;
}

export async function updateLesson(
  courseId: string,
  lessonId: string,
  body: UpdateLessonBody,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);

  const setFields: Record<string, unknown> = {};
  const unsetFields: Record<string, 1> = {};

  if (body.chapterId !== undefined) {
    const chapter = await CourseChapterModel.findOne({
      _id: body.chapterId,
      courseId: course._id,
    }).lean();
    if (!chapter) {
      throw new NotFoundError("Chương học không tồn tại trong khóa học này.");
    }
    setFields.chapterId = new mongoose.Types.ObjectId(body.chapterId);
  }
  if (body.title !== undefined) setFields.title = body.title;
  if (body.order !== undefined) setFields.order = body.order;
  if (body.isFreePreview !== undefined) setFields.isFreePreview = body.isFreePreview;
  if (body.video === null) unsetFields.video = 1;
  else if (body.video !== undefined) {
    setFields.video = normalizeLessonVideoInput(body.video);
  }
  if (body.documents !== undefined) {
    if (body.documents.length > 0) {
      await assertValidCoursePdfDocuments(
        body.documents.map((doc) => doc.mediaId),
        actor
      );
    }
    setFields.documents = body.documents.map((doc) => ({
      ...(doc._id ? { _id: new mongoose.Types.ObjectId(doc._id) } : {}),
      title: doc.title,
      category: doc.category,
      mediaId: new mongoose.Types.ObjectId(doc.mediaId),
      ...(doc.pageCount !== undefined ? { pageCount: doc.pageCount } : {}),
    }));
  }
  if (body.practiceExamId === null) unsetFields.practiceExamId = 1;
  else if (body.practiceExamId !== undefined) {
    setFields.practiceExamId = new mongoose.Types.ObjectId(body.practiceExamId);
  }
  if (body.requirePracticeSubmit !== undefined) {
    setFields.requirePracticeSubmit = body.requirePracticeSubmit;
  }
  if (body.summaryDoc === null) unsetFields.summaryDoc = 1;
  else if (body.summaryDoc !== undefined) setFields.summaryDoc = body.summaryDoc;
  if (body.summaryDoc !== undefined) setFields.richMediaIds = collectRichDocMediaIds(body.summaryDoc);
  if (body.summaryText === null) unsetFields.summaryText = 1;
  else if (body.summaryText !== undefined) setFields.summaryText = body.summaryText;
  if (body.status !== undefined) setFields.status = body.status;

  const updateOp: Record<string, unknown> = {};
  if (Object.keys(setFields).length > 0) updateOp.$set = setFields;
  if (Object.keys(unsetFields).length > 0) updateOp.$unset = unsetFields;

  const updated = await CourseLessonModel.findOneAndUpdate(
    { _id: lessonId, courseId: course._id },
    updateOp,
    { returnDocument: "after", runValidators: true }
  ).lean();
  if (!updated) {
    throw new AppError(404, "COURSE_LESSON_NOT_FOUND", "Không tìm thấy bài học.");
  }

  await recalculateCourseStats(course._id);
  return updated;
}

export async function deleteLesson(
  courseId: string,
  lessonId: string,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const deleted = await CourseLessonModel.findOneAndDelete({
    _id: lessonId,
    courseId: course._id,
  });
  if (!deleted) {
    throw new AppError(404, "COURSE_LESSON_NOT_FOUND", "Không tìm thấy bài học.");
  }
  await recalculateCourseStats(course._id);
  return { deleted: true };
}

export async function reorderLessons(
  courseId: string,
  items: ReorderLessonsBody["items"],
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const uniqueChapterIds = Array.from(new Set(items.map((item) => item.chapterId)));
  if (uniqueChapterIds.length > 0) {
    const matchingChapters = await CourseChapterModel.find({
      _id: { $in: uniqueChapterIds.map((id) => new mongoose.Types.ObjectId(id)) },
      courseId: course._id,
    })
      .select("_id")
      .lean();
    if (matchingChapters.length !== uniqueChapterIds.length) {
      throw new NotFoundError("Chương học không tồn tại trong khóa học này.");
    }
  }
  await Promise.all(
    items.map((item) =>
      CourseLessonModel.updateOne(
        { _id: new mongoose.Types.ObjectId(item.lessonId), courseId: course._id },
        {
          $set: {
            chapterId: new mongoose.Types.ObjectId(item.chapterId),
            order: item.order,
          },
        }
      )
    )
  );
  return { reordered: items.length };
}

export async function listCourseEnrollments(
  courseId: string,
  query: ListCourseEnrollmentsQuery,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const filter: Record<string, unknown> = { courseId: course._id };
  if (query.status) {
    filter.status = query.status;
  }

  const page = query.page ?? 1;
  const limit = query.limit ?? 20;

  const [items, total] = await Promise.all([
    CourseEnrollmentModel.find(filter)
      .populate("userId", "fullName email")
      .populate("lastLessonId", "title")
      .sort({ enrolledAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    CourseEnrollmentModel.countDocuments(filter),
  ]);

  return {
    items: items.map((en) => {
      const user = en.userId as unknown as {
        _id?: Types.ObjectId;
        fullName?: string;
        email?: string;
      } | null;
      const lastLesson = en.lastLessonId as unknown as {
        _id?: Types.ObjectId;
        title?: string;
      } | null;
      return {
        id: en._id.toString(),
        userId: user?._id?.toString() ?? String(en.userId),
        studentName: user?.fullName ?? "Học viên",
        studentEmail: user?.email ?? "",
        status: en.status,
        source: en.source,
        enrolledAt: en.enrolledAt,
        expiresAt: en.expiresAt ?? null,
        completedLessonsCount: en.completedLessonsCount ?? 0,
        progressPct: en.progressPct ?? 0,
        lastLessonId: lastLesson?._id?.toString() ?? null,
        lastLessonTitle: lastLesson?.title ?? null,
        lastAccessedAt: en.lastAccessedAt ?? null,
      };
    }),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function grantCourseEnrollments(
  courseId: string,
  body: GrantCourseEnrollmentBody,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const targetIdSet = new Set<string>(body.studentIds ?? []);

  if (body.classId) {
    const cls = (await ClassModel.findById(body.classId)
      .select("teacherId students")
      .lean()) as { teacherId?: Types.ObjectId; students?: Types.ObjectId[] } | null;
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    if (actor.role !== "admin" && cls.teacherId?.toString() !== actor.id) {
      throw new ForbiddenError("FORBIDDEN", "Bạn không phụ trách lớp học này.");
    }
    for (const sid of cls.students ?? []) {
      targetIdSet.add(sid.toString());
    }
  }

  const targetIds = Array.from(targetIdSet);
  if (targetIds.length === 0) {
    return { grantedCount: 0, userIds: [] };
  }

  const now = new Date();
  const durationDays =
    body.durationDays !== undefined ? body.durationDays : course.defaultDurationDays;
  const expiresAt =
    durationDays && durationDays > 0 ? addDays(now, durationDays) : null;
  const grantedByObjId = new mongoose.Types.ObjectId(actor.id);

  const existingEnrollments = (await CourseEnrollmentModel.find({
    courseId: course._id,
    userId: { $in: targetIds.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("userId status")
    .lean()) as unknown as Array<{ userId: Types.ObjectId; status: string }>;

  const grantFields = {
    status: "active" as const,
    source: "admin" as const,
    grantedBy: grantedByObjId,
    enrolledAt: now,
    expiresAt,
  };
  await CourseEnrollmentModel.bulkWrite(
    targetIds.map((id) => ({
      updateOne: {
        filter: { userId: new mongoose.Types.ObjectId(id), courseId: course._id },
        update: {
          $set: grantFields,
          $setOnInsert: { completedLessonsCount: 0, progressPct: 0 },
        },
        upsert: true,
      },
    }))
  );
  const newlyActiveCount = targetIds.length -
    existingEnrollments.filter((enrollment) => enrollment.status === "active").length;

  if (newlyActiveCount > 0) {
    await CourseModel.updateOne(
      { _id: course._id },
      { $inc: { "stats.enrolledCount": newlyActiveCount } }
    );
  }

  void notifyUsersBulk(targetIds, {
    type: "course_enrolled",
    title: "Bạn đã được cấp quyền vào khóa học",
    body: `Bạn đã được mở khóa học "${course.title}".`,
    linkUrl: `/student/courses/${course.slug}`,
    metadata: { courseId: course._id.toString(), slug: course.slug },
  });

  return { grantedCount: targetIds.length, userIds: targetIds };
}

export async function updateCourseEnrollment(
  courseId: string,
  enrollmentId: string,
  body: UpdateCourseEnrollmentBody,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const setFields: Record<string, unknown> = {};
  if (body.expiresAt !== undefined) {
    setFields.expiresAt = body.expiresAt === null ? null : new Date(body.expiresAt);
  }
  if (body.status !== undefined) {
    setFields.status = body.status;
  }

  const updated = await CourseEnrollmentModel.findOneAndUpdate(
    { _id: enrollmentId, courseId: course._id },
    { $set: setFields },
    { returnDocument: "after", runValidators: true }
  ).lean();
  if (!updated) {
    throw new NotFoundError("Ghi danh khóa học không tồn tại.");
  }
  return updated;
}

export async function revokeCourseEnrollment(
  courseId: string,
  enrollmentId: string,
  actor: CourseActor
) {
  const course = await assertTeacherCanManageCourse(courseId, actor);
  const revoked = await CourseEnrollmentModel.findOneAndUpdate(
    { _id: enrollmentId, courseId: course._id },
    { $set: { status: "revoked" } },
    { returnDocument: "after" }
  ).lean();
  if (!revoked) {
    throw new NotFoundError("Ghi danh khóa học không tồn tại.");
  }
  return revoked;
}

// ---------- Billing Integration ----------

export async function resolveCourseForBillingOrder(
  itemId: string,
  userId: string
): Promise<CourseOrderResolution> {
  const query = OBJECT_ID_REGEX.test(itemId)
    ? { _id: itemId }
    : { slug: itemId.trim().toLowerCase() };
  const course = (await CourseModel.findOne(query)
    .select("_id title priceVnd status accessModel")
    .lean()) as {
    _id: Types.ObjectId;
    title: string;
    priceVnd?: number;
    status: string;
    accessModel: string;
  } | null;

  if (!course) {
    throw new AppError(404, "COURSE_NOT_FOUND", "Khóa học không tồn tại.");
  }
  if (course.status !== "published") {
    throw new ForbiddenError("COURSE_NOT_PUBLISHED", "Khóa học chưa được xuất bản.");
  }
  if (
    course.accessModel === "pro_included" ||
    typeof course.priceVnd !== "number" ||
    course.priceVnd <= 0
  ) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Khóa học này không bán lẻ trực tiếp."
    );
  }

  const existing = (await CourseEnrollmentModel.findOne({
    userId: new mongoose.Types.ObjectId(userId),
    courseId: course._id,
  }).lean()) as ICourseEnrollment | null;

  const now = new Date();
  if (
    existing &&
    existing.status === "active" &&
    (existing.source === "vietqr" || existing.source === "admin") &&
    (!existing.expiresAt || new Date(existing.expiresAt).getTime() > now.getTime())
  ) {
    throw new ConflictError(
      "COURSE_ALREADY_ENROLLED",
      "Bạn đã sở hữu khóa học này rồi."
    );
  }

  return {
    courseId: course._id,
    amountVnd: Math.round(course.priceVnd),
    title: course.title,
  };
}

export async function activateCourseFromBillingOrder(params: {
  userId: string;
  courseId: string;
  orderId: Types.ObjectId;
  paidAt: Date;
}): Promise<void> {
  const courseObjId = new mongoose.Types.ObjectId(params.courseId);
  const userObjId = new mongoose.Types.ObjectId(params.userId);
  const course = (await CourseModel.findById(courseObjId)
    .select("defaultDurationDays")
    .lean()) as { defaultDurationDays?: number | null } | null;

  const expiresAt =
    course?.defaultDurationDays && course.defaultDurationDays > 0
      ? addDays(params.paidAt, course.defaultDurationDays)
      : null;

  const existing = (await CourseEnrollmentModel.findOne({
    userId: userObjId,
    courseId: courseObjId,
  })
    .select("_id status orderId enrolledAt")
    .lean()) as Pick<ICourseEnrollment, "status" | "orderId" | "enrolledAt"> | null;
  if (existing?.orderId?.equals(params.orderId) ||
      (existing?.enrolledAt && existing.enrolledAt > params.paidAt)) return;

  await CourseEnrollmentModel.findOneAndUpdate(
    { userId: userObjId, courseId: courseObjId },
    {
      $set: {
        status: "active",
        source: "vietqr",
        orderId: params.orderId,
        enrolledAt: params.paidAt,
        expiresAt,
      },
      $setOnInsert: {
        completedLessonsCount: 0,
        progressPct: 0,
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  );

  if (!existing || existing.status !== "active") {
    await CourseModel.updateOne(
      { _id: courseObjId },
      { $inc: { "stats.enrolledCount": 1 } }
    );
  }

  logger.info("courses.vietqr_enrollment_activated", {
    userId: params.userId,
    courseId: params.courseId,
    orderId: params.orderId.toString(),
  });
}

let courseBillingHandlersRegistered = false;

export function registerCourseBillingHandlers(): void {
  registerCourseOrderResolver(resolveCourseForBillingOrder);
  registerCoursePaymentActivator(activateCourseFromBillingOrder);
  courseBillingHandlersRegistered = true;
}

export function areCourseBillingHandlersRegistered(): boolean {
  return courseBillingHandlersRegistered;
}

// Keep unused import guard clean if UserModel used later in extensions
void UserModel;
