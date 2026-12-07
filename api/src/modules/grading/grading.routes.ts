import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as gradingController from "./grading.controller.js";
import {
  CreateGradingClaimSchema,
  GradeWritingSchema,
  PendingGradingQuerySchema,
  ReleaseGradingClaimParamsSchema,
} from "./grading.validation.js";

const gradingRouter = Router();

gradingRouter.get(
  "/pending",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(PendingGradingQuerySchema),
  gradingController.getPending
);

gradingRouter.get(
  "/speaking/pending",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(PendingGradingQuerySchema),
  gradingController.getPendingSpeaking
);

gradingRouter.post(
  "/claims",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(CreateGradingClaimSchema),
  gradingController.acquireClaim
);

gradingRouter.delete(
  "/claims/:attemptId/:kind",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(ReleaseGradingClaimParamsSchema),
  gradingController.releaseClaim
);

const writingReviewRouter = Router();

writingReviewRouter.post(
  "/",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(GradeWritingSchema),
  gradingController.gradeWriting
);

const gradingAttemptRouter = Router();

gradingAttemptRouter.get(
  "/:id/grading",
  authenticate,
  requireRoles("teacher", "admin"),
  gradingController.getForGrading
);

gradingAttemptRouter.get(
  "/:id/speaking-grading",
  authenticate,
  requireRoles("teacher", "admin"),
  gradingController.getSpeakingForGrading
);

export { gradingRouter as gradingRoutes };
export { writingReviewRouter as writingReviewRoutes };
export { gradingAttemptRouter as gradingAttemptRoutes };
export default gradingRouter;
