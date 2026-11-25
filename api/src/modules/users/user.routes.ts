import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as dashboardController from "../dashboard/dashboard.controller.js";
import * as userController from "./user.controller.js";
import {
  AdminResetPasswordSchema,
  ApproveUserSchema,
  CreateUserSchema,
  IssueWarningSchema,
  ListStudentsSchema,
  ListUsersSchema,
  RejectUserSchema,
  UpdateProfileSchema,
  UpdateUserStatusSchema,
  UpdateUserTierSchema,
} from "./user.validation.js";

const router = Router();

router.get("/me", authenticate, userController.getMe);
router.patch("/me", authenticate, validate(UpdateProfileSchema), userController.updateMe);
router.get("/me/warnings", authenticate, userController.getMyWarnings);
router.patch(
  "/me/warnings/:warningId/acknowledge",
  authenticate,
  userController.acknowledgeWarning
);
router.get(
  "/dashboard/student",
  authenticate,
  requireRoles("student"),
  dashboardController.getStudentDashboard
);
router.get(
  "/dashboard/teacher",
  authenticate,
  requireRoles("teacher", "admin"),
  dashboardController.getTeacherDashboard
);
router.get(
  "/students",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(ListStudentsSchema),
  userController.listStudents
);
router.get(
  "/",
  authenticate,
  requireRoles("admin"),
  validate(ListUsersSchema),
  userController.listUsers
);
router.post(
  "/",
  authenticate,
  requireRoles("admin"),
  validate(CreateUserSchema),
  userController.createUser
);
router.post(
  "/:id/approve",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(ApproveUserSchema),
  userController.approveUser
);
router.post(
  "/:id/reject",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(RejectUserSchema),
  userController.rejectUser
);
router.patch(
  "/:id/tier",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(UpdateUserTierSchema),
  userController.updateUserTier
);
router.patch(
  "/:id/status",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(UpdateUserStatusSchema),
  userController.updateUserStatus
);
router.delete(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  userController.deleteUser
);
router.post(
  "/:id/warnings",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(IssueWarningSchema),
  userController.issueWarning
);
router.get(
  "/:id/warnings",
  authenticate,
  requireRoles("teacher", "admin"),
  userController.listStudentWarnings
);
router.delete(
  "/:id/warnings/:warningId",
  authenticate,
  requireRoles("teacher", "admin"),
  userController.deleteWarning
);
router.post(
  "/:id/reset-password",
  authenticate,
  requireRoles("admin"),
  validate(AdminResetPasswordSchema),
  userController.adminResetPassword
);
router.post(
  "/:id/revoke-sessions",
  authenticate,
  requireRoles("admin"),
  userController.revokeSessions
);

export { router as userRoutes };
export default router;
