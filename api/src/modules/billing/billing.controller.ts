import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as billingService from "./billing.service.js";
import * as sepayService from "./sepay.service.js";
import type {
  ConfirmAdminOrderBody,
  CreateAdminPlanBody,
  CreatePaymentOrderBody,
  CreateTeacherGradingRequestBody,
  ListAdminOrdersQuery,
  ListMyGradingRequestsQuery,
  ListMyOrdersQuery,
  UpdateAdminPlanBody,
} from "./billing.validation.js";

export async function listPlans(_req: Request, res: Response): Promise<void> {
  const plans = await billingService.listActiveBillingPlans();
  sendSuccess(res, plans);
}

export async function createOrder(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as CreatePaymentOrderBody;
  const order = await billingService.createPaymentOrder(user.id, body);
  sendSuccess(res, order, 201);
}

export async function listMyOrders(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = req.query as unknown as ListMyOrdersQuery;
  const result = await billingService.listMyOrders(user.id, query);
  sendSuccess(res, result.items, 200, result.pagination);
}

export async function getOrderByCode(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const orderCode = req.params.orderCode as string;
  const order = await billingService.getOrderByCode(orderCode, {
    id: user.id,
    role: user.role,
  });
  sendSuccess(res, {
    orderCode: order.orderCode,
    itemType: order.itemType,
    itemId: order.itemId,
    planCode: order.planCode ?? null,
    courseId: order.courseId ? order.courseId.toString() : null,
    targetAttemptId: order.targetAttemptId ? order.targetAttemptId.toString() : null,
    amountVnd: order.amountVnd,
    status: order.status,
    paidSource: order.paidSource ?? null,
    qrImageUrl: order.qrImageUrl,
    bankInfo: order.bankInfo,
    paidAt: order.paidAt ?? null,
    expiresAt: order.expiresAt,
  });
}

export async function cancelOrder(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const orderCode = req.params.orderCode as string;
  const order = await billingService.cancelMyOrder(orderCode, user.id);
  sendSuccess(res, order);
}

export async function getMySubscription(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const summary = await billingService.getMySubscriptionSummary(user.id);
  sendSuccess(res, summary);
}

export async function handleSepayWebhook(req: Request, res: Response): Promise<void> {
  sepayService.verifySepayWebhookAuth(req);
  const payload = (req.body ?? {}) as sepayService.SepayWebhookPayload;
  const result = await sepayService.processSepayWebhook(payload);
  res.status(200).json(result);
}

export async function listAdminPlans(_req: Request, res: Response): Promise<void> {
  const plans = await billingService.listAdminBillingPlans();
  sendSuccess(res, plans);
}

export async function createAdminPlan(req: Request, res: Response): Promise<void> {
  const body = req.body as CreateAdminPlanBody;
  const plan = await billingService.createAdminBillingPlan(body);
  sendSuccess(res, plan, 201);
}

export async function updateAdminPlan(req: Request, res: Response): Promise<void> {
  const id = req.params.id as string;
  const body = req.body as UpdateAdminPlanBody;
  const plan = await billingService.updateAdminBillingPlan(id, body);
  sendSuccess(res, plan);
}

export async function listAdminOrders(req: Request, res: Response): Promise<void> {
  const query = req.query as unknown as ListAdminOrdersQuery;
  const result = await billingService.listAdminOrders(query);
  sendSuccess(res, result.items, 200, result.pagination);
}

export async function confirmAdminOrder(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const orderCode = req.params.orderCode as string;
  const body = (req.body ?? {}) as ConfirmAdminOrderBody;
  const order = await billingService.confirmOrderManually(
    orderCode,
    actor.id,
    body.note
  );
  sendSuccess(res, order);
}

export async function getAdminSummary(_req: Request, res: Response): Promise<void> {
  const summary = await billingService.getAdminBillingSummary();
  sendSuccess(res, summary);
}

export async function createGradingRequest(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as CreateTeacherGradingRequestBody;
  const request = await billingService.createTeacherGradingRequest(user.id, body);
  sendSuccess(res, request, 201);
}

export async function listMyGradingRequests(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = (req.query ?? {}) as unknown as ListMyGradingRequestsQuery;
  const items = await billingService.listMyTeacherGradingRequests(
    user.id,
    query.attemptId
  );
  sendSuccess(res, items);
}

export async function cancelGradingRequest(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const cancelled = await billingService.cancelTeacherGradingRequest(id, user.id);
  sendSuccess(res, cancelled);
}
