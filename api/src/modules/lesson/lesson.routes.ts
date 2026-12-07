import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as lessonController from "./lesson.controller.js";
import {
  AttemptIdParamSchema,
  CheckAttemptLessonSchema,
  CheckWarmupLessonSchema,
  GetPreLessonSchema,
  UpdateLessonProgressSchema,
} from "./lesson.validation.js";

const lessonPracticeRoutes = Router();

lessonPracticeRoutes.get(
  "/exams/:examId/lesson/pre",
  authenticate,
  requireRoles("student"),
  validate(GetPreLessonSchema),
  lessonController.getPreLesson
);

lessonPracticeRoutes.post(
  "/exams/:examId/lesson/warmup/check",
  authenticate,
  requireRoles("student"),
  validate(CheckWarmupLessonSchema),
  lessonController.checkWarmup
);

const lessonAttemptRoutes = Router();

lessonAttemptRoutes.get(
  "/:id/lesson",
  authenticate,
  requireRoles("student", "teacher", "admin"),
  validate(AttemptIdParamSchema),
  lessonController.getAttemptLesson
);

lessonAttemptRoutes.patch(
  "/:id/lesson/progress",
  authenticate,
  requireRoles("student"),
  validate(UpdateLessonProgressSchema),
  lessonController.updateProgress
);

lessonAttemptRoutes.post(
  "/:id/lesson/check",
  authenticate,
  requireRoles("student"),
  validate(CheckAttemptLessonSchema),
  lessonController.checkAttemptLesson
);

export { lessonPracticeRoutes, lessonAttemptRoutes };
