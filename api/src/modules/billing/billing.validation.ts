import { z } from "zod";
import { BILLING_PLAN_CODES } from "./billing-plan.model.js";

const objectIdString = z.string().regex(/^[0-9a-fA-F]{24}$/, "Mã ID không hợp lệ");
const orderCodeString = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{4,32}$/, "Mã đơn hàng không hợp lệ");

export const CreatePaymentOrderSchema = z.object({
  body: z.object({
    itemType: z.enum(["plan", "course"]),
    itemId: z.string().trim().min(1, "Thiếu mã sản phẩm").max(80),
    targetAttemptId: objectIdString.optional(),
    targetSkill: z.enum(["writing", "speaking"]).optional(),
  }),
});

export const ListMyOrdersSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
    status: z
      .enum(["pending", "paid", "expired", "cancelled", "amount_mismatch"])
      .optional(),
  }),
});

export const OrderCodeParamSchema = z.object({
  params: z.object({
    orderCode: orderCodeString,
  }),
});

export const CreateAdminPlanSchema = z.object({
  body: z.object({
    code: z.enum(BILLING_PLAN_CODES),
    name: z.string().trim().min(2).max(120),
    type: z.enum(["subscription", "grading_pack"]),
    durationDays: z.coerce.number().int().positive().max(3650).optional(),
    gradingCredits: z.coerce.number().int().positive().max(500).optional(),
    priceVnd: z.coerce.number().int().min(0).max(100_000_000),
    originalPriceVnd: z.coerce.number().int().min(0).max(100_000_000).optional(),
    features: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    badge: z.string().trim().max(60).optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
  }),
});

export const UpdateAdminPlanSchema = z.object({
  params: z.object({
    id: objectIdString,
  }),
  body: z.object({
    name: z.string().trim().min(2).max(120).optional(),
    durationDays: z.coerce.number().int().positive().max(3650).optional(),
    gradingCredits: z.coerce.number().int().positive().max(500).optional(),
    priceVnd: z.coerce.number().int().min(0).max(100_000_000).optional(),
    originalPriceVnd: z.coerce.number().int().min(0).max(100_000_000).nullable().optional(),
    features: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    badge: z.string().trim().max(60).nullable().optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.coerce.number().int().min(0).max(1000).optional(),
  }),
});

export const ListAdminOrdersSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
    status: z
      .enum(["pending", "paid", "expired", "cancelled", "amount_mismatch"])
      .optional(),
    itemType: z.enum(["plan", "course"]).optional(),
    search: z.string().trim().max(100).optional(),
  }),
});

export const ConfirmAdminOrderSchema = z.object({
  params: z.object({
    orderCode: orderCodeString,
  }),
  body: z.object({
    note: z.string().trim().max(500).optional(),
  }),
});

export const CreateTeacherGradingRequestSchema = z.object({
  body: z.object({
    attemptId: objectIdString,
    skill: z.enum(["writing", "speaking"]),
    studentNote: z.string().trim().max(500).optional(),
  }),
});

export const ListMyGradingRequestsSchema = z.object({
  query: z.object({
    attemptId: objectIdString.optional(),
  }),
});

export const GradingRequestIdParamSchema = z.object({
  params: z.object({
    id: objectIdString,
  }),
});

export type CreatePaymentOrderBody = z.infer<typeof CreatePaymentOrderSchema>["body"];
export type ListMyOrdersQuery = z.infer<typeof ListMyOrdersSchema>["query"];
export type CreateAdminPlanBody = z.infer<typeof CreateAdminPlanSchema>["body"];
export type UpdateAdminPlanBody = z.infer<typeof UpdateAdminPlanSchema>["body"];
export type ListAdminOrdersQuery = z.infer<typeof ListAdminOrdersSchema>["query"];
export type ConfirmAdminOrderBody = z.infer<typeof ConfirmAdminOrderSchema>["body"];
export type CreateTeacherGradingRequestBody = z.infer<
  typeof CreateTeacherGradingRequestSchema
>["body"];
export type ListMyGradingRequestsQuery = z.infer<typeof ListMyGradingRequestsSchema>["query"];
