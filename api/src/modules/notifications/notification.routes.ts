import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as notificationController from "./notification.controller.js";
import {
  ListNotificationsSchema,
  NotificationIdParamSchema,
} from "./notification.validation.js";

const router = Router();

router.use(authenticate);

router.get(
  "/",
  validate(ListNotificationsSchema),
  notificationController.listNotifications
);
router.patch("/read-all", notificationController.markAllRead);
router.patch(
  "/:id/read",
  validate(NotificationIdParamSchema),
  notificationController.markRead
);

export { router as notificationRoutes };
export default router;
