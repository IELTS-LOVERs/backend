import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import { z } from "zod";
import * as dashboardController from "./dashboard.controller.js";

const router = Router();

router.get(
  "/student",
  authenticate,
  requireRoles("student"),
  dashboardController.getStudentDashboard
);

router.get(
  "/teacher",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(z.object({ query: z.object({ classId: z.string().regex(/^[a-f0-9]{24}$/i).optional() }) })),
  dashboardController.getTeacherDashboard
);

router.get(
  "/materials-summary",
  authenticate,
  requireRoles("teacher", "admin"),
  dashboardController.getMaterialsSummary
);

router.get(
  "/admin",
  authenticate,
  requireRoles("admin"),
  dashboardController.getAdminDashboard
);

export { router as dashboardRoutes };
export default router;
