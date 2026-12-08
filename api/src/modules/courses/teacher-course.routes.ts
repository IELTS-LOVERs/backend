import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as courseController from "./course.controller.js";
import {
  CreateChapterSchema,
  CreateCourseSchema,
  CreateLessonSchema,
  GrantCourseEnrollmentSchema,
  ListCourseEnrollmentsSchema,
  ReorderChaptersSchema,
  ReorderLessonsSchema,
  TeacherChapterParamSchema,
  TeacherCourseIdParamSchema,
  TeacherEnrollmentParamSchema,
  TeacherLessonParamSchema,
  UpdateChapterSchema,
  UpdateCourseEnrollmentSchema,
  UpdateCourseSchema,
  UpdateLessonWithIdParamSchema,
} from "./course.validation.js";

const router = Router();

router.use(authenticate, requireRoles("admin", "teacher"), requireTeacherMode("full"));

router.get("/", courseController.listTeacherCourses);
router.post("/", validate(CreateCourseSchema), courseController.createTeacherCourse);
router.get(
  "/:courseId",
  validate(TeacherCourseIdParamSchema),
  courseController.getTeacherCourseDetail
);
router.patch(
  "/:courseId",
  validate(UpdateCourseSchema),
  courseController.updateTeacherCourse
);
router.delete(
  "/:courseId",
  validate(TeacherCourseIdParamSchema),
  courseController.deleteTeacherCourse
);

router.post(
  "/:courseId/chapters",
  validate(CreateChapterSchema),
  courseController.createChapter
);
router.patch(
  "/:courseId/chapters/reorder",
  validate(ReorderChaptersSchema),
  courseController.reorderChapters
);
router.patch(
  "/:courseId/chapters/:chapterId",
  validate(UpdateChapterSchema),
  courseController.updateChapter
);
router.delete(
  "/:courseId/chapters/:chapterId",
  validate(TeacherChapterParamSchema),
  courseController.deleteChapter
);

router.post(
  "/:courseId/lessons",
  validate(CreateLessonSchema),
  courseController.createLesson
);
router.patch(
  "/:courseId/lessons/reorder",
  validate(ReorderLessonsSchema),
  courseController.reorderLessons
);
router.patch(
  "/:courseId/lessons/:lessonId",
  validate(UpdateLessonWithIdParamSchema),
  courseController.updateLesson
);
router.delete(
  "/:courseId/lessons/:lessonId",
  validate(TeacherLessonParamSchema),
  courseController.deleteLesson
);

router.get(
  "/:courseId/enrollments",
  validate(ListCourseEnrollmentsSchema),
  courseController.listCourseEnrollments
);
router.post(
  "/:courseId/enrollments/grant",
  validate(GrantCourseEnrollmentSchema),
  courseController.grantCourseEnrollments
);
router.patch(
  "/:courseId/enrollments/:enrollmentId",
  validate(UpdateCourseEnrollmentSchema),
  courseController.updateCourseEnrollment
);
router.delete(
  "/:courseId/enrollments/:enrollmentId",
  validate(TeacherEnrollmentParamSchema),
  courseController.revokeCourseEnrollment
);

export { router as teacherCourseRoutes };
export default router;
