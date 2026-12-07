import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as placementController from "./placement.controller.js";
import {
  CreatePlacementInvitationsSchema,
  GetPlacementResultSchema,
  ListPlacementInvitationsSchema,
  StartPlacementSchema,
  UpdatePlacementInvitationSchema,
} from "./placement.validation.js";

const placementRoutes = Router();

placementRoutes.get(
  "/current",
  authenticate,
  requireRoles("student"),
  placementController.getCurrentPlacement
);
placementRoutes.post(
  "/start",
  authenticate,
  requireRoles("student"),
  validate(StartPlacementSchema),
  placementController.startPlacement
);
placementRoutes.get(
  "/results/:attemptId",
  authenticate,
  validate(GetPlacementResultSchema),
  placementController.getPlacementResult
);

const teacherPlacementRoutes = Router();

teacherPlacementRoutes.use(
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full")
);

teacherPlacementRoutes.get(
  "/invitations",
  validate(ListPlacementInvitationsSchema),
  placementController.listPlacementInvitations
);
teacherPlacementRoutes.post(
  "/invitations",
  validate(CreatePlacementInvitationsSchema),
  placementController.createPlacementInvitations
);
teacherPlacementRoutes.patch(
  "/invitations/:id",
  validate(UpdatePlacementInvitationSchema),
  placementController.updatePlacementInvitation
);

export { placementRoutes, teacherPlacementRoutes };
export default placementRoutes;
