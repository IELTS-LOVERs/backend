import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import { HeatmapQuerySchema } from "../practice/practice.validation.js";
import * as studyPlanController from "./study-plan.controller.js";
import {
  CreateStudyPlanSchema,
  StudentStudyPlanParamSchema,
} from "./study-plan.validation.js";

const studyPlanRoutes = Router();

studyPlanRoutes.get(
  "/current",
  authenticate,
  requireRoles("student"),
  studyPlanController.getCurrentStudyPlan
);
studyPlanRoutes.post(
  "/",
  authenticate,
  requireRoles("student"),
  validate(CreateStudyPlanSchema, "PLAN_INPUT_INVALID"),
  studyPlanController.createStudyPlan
);
studyPlanRoutes.post(
  "/current/regenerate",
  authenticate,
  requireRoles("student"),
  studyPlanController.regenerateCurrentStudyPlan
);
studyPlanRoutes.get(
  "/heatmap",
  authenticate,
  requireRoles("student"),
  validate(HeatmapQuerySchema),
  studyPlanController.getStudyPlanHeatmap
);

const studentStudyPlanRoutes = Router();

studentStudyPlanRoutes.get(
  "/:id/study-plan",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(StudentStudyPlanParamSchema),
  studyPlanController.getStudentStudyPlan
);
studentStudyPlanRoutes.post(
  "/:id/study-plan/regenerate",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(StudentStudyPlanParamSchema),
  studyPlanController.regenerateStudentStudyPlan
);

export { studyPlanRoutes, studentStudyPlanRoutes };
export default studyPlanRoutes;
