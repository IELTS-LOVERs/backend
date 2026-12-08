import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import { streamProtectedCoursePdf } from "./course-pdf.service.js";
import * as courseService from "./course.service.js";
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

function toActor(req: Request): courseService.CourseActor | undefined {
  if (!req.user) return undefined;
  return {
    id: req.user.id,
    role: req.user.role,
    accountTier: req.user.accountTier,
    proExpiresAt: req.user.proExpiresAt ?? null,
    proTrialEndsAt: req.user.proTrialEndsAt ?? null,
    teacherMode: req.user.teacherMode,
  };
}

export async function listCourses(req: Request, res: Response): Promise<void> {
  const query = req.query as unknown as ListPublicCoursesQuery;
  const items = await courseService.listPublishedCourses(query, toActor(req));
  sendSuccess(res, items);
}

export async function getCourseBySlug(req: Request, res: Response): Promise<void> {
  const detail = await courseService.getCourseDetailBySlug(
    String(req.params.slug),
    toActor(req)
  );
  sendSuccess(res, detail);
}

export async function enrollCourse(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const enrollment = await courseService.enrollInCourse(String(req.params.slug), {
    id: user.id,
    role: user.role,
    accountTier: user.accountTier,
    proExpiresAt: user.proExpiresAt ?? null,
    proTrialEndsAt: user.proTrialEndsAt ?? null,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, enrollment, 201);
}

export async function getCourseLesson(req: Request, res: Response): Promise<void> {
  const detail = await courseService.getCourseLessonDetail(
    String(req.params.slug),
    String(req.params.lessonId),
    toActor(req)
  );
  sendSuccess(res, detail);
}

export async function updateLessonProgress(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await courseService.updateLessonProgress(
    String(req.params.slug),
    String(req.params.lessonId),
    req.body as UpdateLessonProgressBody,
    {
      id: user.id,
      role: user.role,
      accountTier: user.accountTier,
      proExpiresAt: user.proExpiresAt ?? null,
      proTrialEndsAt: user.proTrialEndsAt ?? null,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result);
}

export async function streamLessonPdf(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  await streamProtectedCoursePdf({
    slug: String(req.params.slug),
    lessonId: String(req.params.lessonId),
    docId: String(req.params.docId),
    actor: {
      id: user.id,
      role: user.role,
      accountTier: user.accountTier,
      proExpiresAt: user.proExpiresAt ?? null,
      proTrialEndsAt: user.proTrialEndsAt ?? null,
      teacherMode: user.teacherMode,
    },
    res,
  });
}

// Teacher / Admin Course Builder Controllers
export async function listTeacherCourses(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const items = await courseService.listTeacherCourses({
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, items);
}

export async function createTeacherCourse(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const course = await courseService.createTeacherCourse(
    req.body as CreateCourseBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, course, 201);
}

export async function getTeacherCourseDetail(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const detail = await courseService.getTeacherCourseDetail(
    String(req.params.courseId),
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, detail);
}

export async function updateTeacherCourse(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const updated = await courseService.updateTeacherCourse(
    String(req.params.courseId),
    req.body as UpdateCourseBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, updated);
}

export async function deleteTeacherCourse(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await courseService.deleteTeacherCourse(
    String(req.params.courseId),
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, result);
}

export async function createChapter(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const chapter = await courseService.createChapter(
    String(req.params.courseId),
    req.body as CreateChapterBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, chapter, 201);
}

export async function updateChapter(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const chapter = await courseService.updateChapter(
    String(req.params.courseId),
    String(req.params.chapterId),
    req.body as UpdateChapterBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, chapter);
}

export async function deleteChapter(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await courseService.deleteChapter(
    String(req.params.courseId),
    String(req.params.chapterId),
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, result);
}

export async function reorderChapters(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as { chapterIds: string[] };
  const result = await courseService.reorderChapters(
    String(req.params.courseId),
    body.chapterIds,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, result);
}

export async function createLesson(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const lesson = await courseService.createLesson(
    String(req.params.courseId),
    req.body as CreateLessonBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, lesson, 201);
}

export async function updateLesson(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const lesson = await courseService.updateLesson(
    String(req.params.courseId),
    String(req.params.lessonId),
    req.body as UpdateLessonBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, lesson);
}

export async function deleteLesson(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await courseService.deleteLesson(
    String(req.params.courseId),
    String(req.params.lessonId),
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, result);
}

export async function reorderLessons(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as ReorderLessonsBody;
  const result = await courseService.reorderLessons(
    String(req.params.courseId),
    body.items,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, result);
}

export async function listCourseEnrollments(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = req.query as unknown as ListCourseEnrollmentsQuery;
  const result = await courseService.listCourseEnrollments(
    String(req.params.courseId),
    query,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, result.items, 200, result.pagination);
}

export async function grantCourseEnrollments(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await courseService.grantCourseEnrollments(
    String(req.params.courseId),
    req.body as GrantCourseEnrollmentBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, result, 201);
}

export async function updateCourseEnrollment(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const updated = await courseService.updateCourseEnrollment(
    String(req.params.courseId),
    String(req.params.enrollmentId),
    req.body as UpdateCourseEnrollmentBody,
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, updated);
}

export async function revokeCourseEnrollment(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const revoked = await courseService.revokeCourseEnrollment(
    String(req.params.courseId),
    String(req.params.enrollmentId),
    { id: user.id, role: user.role, teacherMode: user.teacherMode }
  );
  sendSuccess(res, revoked);
}
