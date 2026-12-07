import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as assignmentController from "./assignment.controller.js";
import {
  BulkCreateAssignmentSchema,
  CreateAssignmentSchema,
  ListAssignmentsQuerySchema,
  MyAssignmentsQuerySchema,
  UpdateAssignmentSchema,
} from "./assignment.validation.js";

const router = Router();

router.get(
  "/",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(ListAssignmentsQuerySchema),
  assignmentController.getAssignments
);
router.post(
  "/bulk",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(BulkCreateAssignmentSchema),
  assignmentController.bulkCreateAssignments
);
router.post(
  "/",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(CreateAssignmentSchema),
  assignmentController.createAssignment
);
router.get(
  "/my",
  authenticate,
  requireRoles("student"),
  validate(MyAssignmentsQuerySchema),
  assignmentController.getMyAssignments
);
router.get(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  assignmentController.getAssignment
);
router.get(
  "/:id/export",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  assignmentController.exportAssignmentReport
);
router.patch(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(UpdateAssignmentSchema),
  assignmentController.updateAssignment
);
router.delete(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  assignmentController.deleteAssignment
);
router.get(
  "/:id/progress",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  assignmentController.getAssignmentProgress
);

export { router as assignmentRoutes };
export default router;
