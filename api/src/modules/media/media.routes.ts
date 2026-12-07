import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as mediaController from "./media.controller.js";
import {
  ListMediaSchema,
  MediaIdParamSchema,
  PresignAvatarUploadSchema,
  PresignUploadSchema,
} from "./media.validation.js";

const router = Router();

router.get(
  "/",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(ListMediaSchema),
  mediaController.listMedia
);
router.post(
  "/presign",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(PresignUploadSchema),
  mediaController.presignUpload
);
router.post(
  "/avatar/presign",
  authenticate,
  validate(PresignAvatarUploadSchema),
  mediaController.presignAvatarUpload
);
router.post(
  "/:id/confirm",
  authenticate,
  validate(MediaIdParamSchema),
  mediaController.confirmUpload
);
router.delete(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(MediaIdParamSchema),
  mediaController.deleteMedia
);

export { router as mediaRoutes };
export default router;
