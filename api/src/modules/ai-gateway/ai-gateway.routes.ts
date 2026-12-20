import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import {
  cancelAdminAiJobController,
  getAdminAiHealthController,
  getAdminAiSettingsController,
  getAdminAiUsageController,
  getAiJobController,
  getMyAiQuotaController,
  updateAdminAiSettingsController,
} from "./ai-gateway.controller.js";
import {
  AiJobParamsSchema,
  GetAiUsageSchema,
  UpdateAiSettingsSchema,
} from "./ai-gateway.validation.js";

const aiJobRoutes = Router();
aiJobRoutes.get("/:id", authenticate, validate(AiJobParamsSchema), getAiJobController);

const aiQuotaRoutes = Router();
aiQuotaRoutes.get("/quota/me", authenticate, getMyAiQuotaController);

const adminAiRoutes = Router();
adminAiRoutes.use(authenticate, requireRoles("admin"));
adminAiRoutes.get("/settings", getAdminAiSettingsController);
adminAiRoutes.put("/settings", validate(UpdateAiSettingsSchema), updateAdminAiSettingsController);
adminAiRoutes.get("/usage", validate(GetAiUsageSchema), getAdminAiUsageController);
adminAiRoutes.post("/jobs/:id/cancel", validate(AiJobParamsSchema), cancelAdminAiJobController);
adminAiRoutes.get("/health", getAdminAiHealthController);

export { adminAiRoutes, aiJobRoutes, aiQuotaRoutes };
