import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as billingController from "./billing.controller.js";
import {
  CreateTeacherGradingRequestSchema,
  GradingRequestIdParamSchema,
  ListMyGradingRequestsSchema,
} from "./billing.validation.js";

const gradingRequestRouter = Router();

gradingRequestRouter.use(authenticate, requireRoles("student"));

gradingRequestRouter.post(
  "/",
  validate(CreateTeacherGradingRequestSchema),
  billingController.createGradingRequest
);

gradingRequestRouter.get(
  "/me",
  validate(ListMyGradingRequestsSchema),
  billingController.listMyGradingRequests
);

gradingRequestRouter.delete(
  "/:id",
  validate(GradingRequestIdParamSchema),
  billingController.cancelGradingRequest
);

export { gradingRequestRouter as gradingRequestRoutes };
