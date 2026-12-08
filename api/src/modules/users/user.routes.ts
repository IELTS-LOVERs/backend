import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as warningController from "../warnings/warning.controller.js";
import { IssueWarningSchema } from "../warnings/warning.validation.js";
import * as userController from "./user.controller.js";
import {
  AdminResetPasswordSchema,
  ApproveUserSchema,
  CreateUserSchema,
  GetTeacherProfileSchema,
  GrantProSchema,
  ListStudentsSchema,
  ListUsersSchema,
  RejectUserSchema,
  UpdateProfileSchema,
  UpdateStudentTrackingSchema,
  UpdateTeacherProfileSchema,
  UpdateUserStatusSchema,
  UpdateUserTierSchema,
} from "./user.validation.js";

const router = Router();

router.get("/me", authenticate, userController.getMe);
router.patch("/me", authenticate, validate(UpdateProfileSchema), userController.updateMe);
router.get("/me/warnings", authenticate, warningController.getMyWarnings);
router.patch(
  "/me/warnings/:warningId/acknowledge",
  authenticate,
  warningController.acknowledgeWarning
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
router.get(
  "/:id/teacher-profile",
  authenticate,
  requireRoles("admin"),
  validate(GetTeacherProfileSchema),
  userController.getTeacherProfile
);
router.patch(
  "/:id/teacher-profile",
  authenticate,
  requireRoles("admin"),
  validate(UpdateTeacherProfileSchema),
  userController.updateTeacherProfile
);
router.post(
  "/:id/approve",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(ApproveUserSchema),
  userController.approveUser
);
router.post(
  "/:id/reject",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(RejectUserSchema),
  userController.rejectUser
);
router.patch(
  "/:id/tier",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(UpdateUserTierSchema),
  userController.updateUserTier
);
router.patch(
  "/:id/status",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(UpdateUserStatusSchema),
  userController.updateUserStatus
);
router.patch(
  "/:id/tracking",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(UpdateStudentTrackingSchema),
  userController.updateStudentTracking
);
router.delete(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  userController.deleteUser
);
router.post(
  "/:id/warnings",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(IssueWarningSchema),
  warningController.issueWarning
);
router.get(
  "/:id/warnings",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  warningController.listStudentWarnings
);
router.delete(
  "/:id/warnings/:warningId",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  warningController.deleteWarning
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

const adminUserRouter = Router();
adminUserRouter.use(authenticate, requireRoles("admin"));
adminUserRouter.post(
  "/:id/grant-pro",
  validate(GrantProSchema),
  userController.grantPro
);

export { router as userRoutes };
export { adminUserRouter as adminUserRoutes };
export default router;
