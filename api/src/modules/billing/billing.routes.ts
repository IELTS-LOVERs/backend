import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as billingController from "./billing.controller.js";
import {
  ConfirmAdminOrderSchema,
  CreateAdminPlanSchema,
  CreatePaymentOrderSchema,
  ListAdminOrdersSchema,
  ListMyOrdersSchema,
  OrderCodeParamSchema,
  UpdateAdminPlanSchema,
} from "./billing.validation.js";

const billingRouter = Router();

billingRouter.get("/plans", billingController.listPlans);
billingRouter.post("/webhooks/sepay", billingController.handleSepayWebhook);

billingRouter.post(
  "/orders",
  authenticate,
  validate(CreatePaymentOrderSchema),
  billingController.createOrder
);
billingRouter.get(
  "/orders/me",
  authenticate,
  validate(ListMyOrdersSchema),
  billingController.listMyOrders
);
billingRouter.get(
  "/orders/:orderCode",
  authenticate,
  validate(OrderCodeParamSchema),
  billingController.getOrderByCode
);
billingRouter.post(
  "/orders/:orderCode/cancel",
  authenticate,
  validate(OrderCodeParamSchema),
  billingController.cancelOrder
);
billingRouter.get(
  "/subscription/me",
  authenticate,
  billingController.getMySubscription
);

const adminBillingRouter = Router();
adminBillingRouter.use(authenticate, requireRoles("admin"));

adminBillingRouter.get("/plans", billingController.listAdminPlans);
adminBillingRouter.post(
  "/plans",
  validate(CreateAdminPlanSchema),
  billingController.createAdminPlan
);
adminBillingRouter.patch(
  "/plans/:id",
  validate(UpdateAdminPlanSchema),
  billingController.updateAdminPlan
);
adminBillingRouter.get(
  "/orders",
  validate(ListAdminOrdersSchema),
  billingController.listAdminOrders
);
adminBillingRouter.post(
  "/orders/:orderCode/confirm",
  validate(ConfirmAdminOrderSchema),
  billingController.confirmAdminOrder
);
adminBillingRouter.get("/summary", billingController.getAdminSummary);

export { billingRouter as billingRoutes };
export { adminBillingRouter as adminBillingRoutes };
