import { Router } from "express";
import {
  authenticate,
  optionalAuthenticate,
} from "../../common/middlewares/auth.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as courseController from "./course.controller.js";
import * as discussionController from "../discussions/discussion.controller.js";
import { discussionCommentLimiter } from "../discussions/discussion.routes.js";
import {
  CreateDiscussionByCourseLessonParamSchema,
  ListDiscussionsByCourseLessonParamSchema,
} from "../discussions/discussion.validation.js";
import {
  CourseLessonParamSchema,
  CoursePdfParamSchema,
  CourseSlugParamSchema,
  ListPublicCoursesSchema,
  UpdateLessonProgressSchema,
} from "./course.validation.js";

const router = Router();

router.get(
  "/",
  optionalAuthenticate,
  validate(ListPublicCoursesSchema),
  courseController.listCourses
);
router.get(
  "/:slug",
  optionalAuthenticate,
  validate(CourseSlugParamSchema),
  courseController.getCourseBySlug
);
router.post(
  "/:slug/enroll",
  authenticate,
  validate(CourseSlugParamSchema),
  courseController.enrollCourse
);
router.get(
  "/:slug/lessons/:lessonId",
  optionalAuthenticate,
  validate(CourseLessonParamSchema),
  courseController.getCourseLesson
);
router.patch(
  "/:slug/lessons/:lessonId/progress",
  authenticate,
  validate(UpdateLessonProgressSchema),
  courseController.updateLessonProgress
);
router.get(
  "/:slug/lessons/:lessonId/pdf/:docId",
  authenticate,
  validate(CoursePdfParamSchema),
  courseController.streamLessonPdf
);
router.get(
  "/:slug/lessons/:lessonId/discussions",
  authenticate,
  validate(ListDiscussionsByCourseLessonParamSchema),
  discussionController.listDiscussions
);
router.post(
  "/:slug/lessons/:lessonId/discussions",
  authenticate,
  discussionCommentLimiter,
  validate(CreateDiscussionByCourseLessonParamSchema),
  discussionController.createComment
);

export { router as courseRoutes };
export default router;
