import crypto from "node:crypto";
import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { BillingPlanModel } from "./billing-plan.model.js";
import { PaymentOrderModel } from "./payment-order.model.js";
import { PaymentWebhookEventModel } from "./payment-webhook-event.model.js";
import { SubscriptionModel } from "./subscription.model.js";
import { TeacherGradingRequestModel } from "./teacher-grading-request.model.js";
import { GradingClaimModel } from "../grading/grading-claim.model.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  opts: {
    id?: mongoose.Types.ObjectId;
    accountTier?: "free" | "premium";
    gradingCredits?: number;
  } = {}
) {
  const id = opts.id ?? new mongoose.Types.ObjectId();
  invalidateAuthUserCache(id.toString());
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: opts.accountTier ?? "free",
    gradingCredits: opts.gradingCredits ?? 0,
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockImplementation((() => {
    const query = {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(user) as Promise<IUser> & {
          lean: () => Promise<IUser>;
        };
        res.lean = vi.fn().mockResolvedValue(user);
        return res;
      }),
    };
    return query as never;
  }) as never);

  return { id, user, token: signAccessToken(user, sessionId) };
}

describe("Billing, SePay Webhook & Grading Request HTTP Routes", () => {
  const origSecret = env.SEPAY_WEBHOOK_SECRET;
  const origMode = env.SEPAY_WEBHOOK_AUTH_MODE;
  const origBank = env.SEPAY_BANK_CODE;
  const origAcc = env.SEPAY_ACCOUNT_NUMBER;
  const origAccName = env.SEPAY_ACCOUNT_NAME;

  beforeEach(() => {
    invalidateAuthUserCache();
    env.SEPAY_WEBHOOK_AUTH_MODE = "hmac";
    env.SEPAY_WEBHOOK_SECRET = "test-webhook-secret-32chars-minimum";
    env.SEPAY_BANK_CODE = "MB";
    env.SEPAY_ACCOUNT_NUMBER = "0123456789";
    env.SEPAY_ACCOUNT_NAME = "IELTSLOVERS";
  });

  afterEach(() => {
    invalidateAuthUserCache();
    env.SEPAY_WEBHOOK_SECRET = origSecret;
    env.SEPAY_WEBHOOK_AUTH_MODE = origMode;
    env.SEPAY_BANK_CODE = origBank;
    env.SEPAY_ACCOUNT_NUMBER = origAcc;
    env.SEPAY_ACCOUNT_NAME = origAccName;
    vi.restoreAllMocks();
  });

  it("GET /api/billing/plans returns active plans publicly", async () => {
    vi.spyOn(BillingPlanModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { code: "PRO_1M", name: "PRO 1 tháng", type: "subscription", priceVnd: 199000 },
        ]),
      }),
    } as never);

    const res = await fetch(`${baseUrl}/api/billing/plans`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: Array<{ code: string }> };
    expect(body.success).toBe(true);
    expect(body.data[0]?.code).toBe("PRO_1M");
  });

  it("POST /api/billing/webhooks/sepay rejects invalid signature with 401 and activates order with valid rawBody HMAC", async () => {
    const badRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-sepay-timestamp": String(Math.floor(Date.now() / 1000)),
        "x-sepay-signature": `sha256=${"a".repeat(64)}`,
      },
      body: JSON.stringify({ id: 555, transferType: "in", transferAmount: 199000 }),
    });
    expect(badRes.status).toBe(401);

    const userId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const payload = {
      id: 777,
      gateway: "MBBank",
      transactionDate: "2026-12-08 10:00:00",
      accountNumber: "0123456789",
      code: "ILTEST1234",
      content: "ILTEST1234",
      transferType: "in",
      transferAmount: 199000,
      referenceCode: "FT777",
    };
    const rawBody = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig =
      "sha256=" +
      crypto
        .createHmac("sha256", env.SEPAY_WEBHOOK_SECRET)
        .update(`${ts}.${rawBody}`)
        .digest("hex");

    vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValueOnce({} as never);
    vi.spyOn(PaymentWebhookEventModel, "updateOne").mockResolvedValueOnce({} as never);
    const orderDoc = {
      _id: orderId,
      orderCode: "ILTEST1234",
      userId,
      itemType: "plan",
      itemId: "PRO_1M",
      planCode: "PRO_1M",
      amountVnd: 199000,
      status: "pending",
      expiresAt: new Date("2026-12-08T03:20:00.000Z"),
    };
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce(orderDoc as never);
    vi.spyOn(PaymentOrderModel, "findOneAndUpdate").mockResolvedValueOnce({
      ...orderDoc,
      status: "paid",
      paidSource: "webhook",
      paidAt: new Date("2026-12-08T03:00:00.000Z"),
    } as never);
    vi.spyOn(BillingPlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        code: "PRO_1M",
        type: "subscription",
        durationDays: 30,
        priceVnd: 199000,
      }),
    } as never);
    vi.spyOn(SubscriptionModel, "findOne").mockResolvedValueOnce(null as never);
    vi.spyOn(SubscriptionModel, "findOneAndUpdate").mockResolvedValueOnce({} as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);

    const okRes = await fetch(`${baseUrl}/api/billing/webhooks/sepay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-sepay-timestamp": ts,
        "x-sepay-signature": sig,
      },
      body: rawBody,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ success: true });
  });

  it("POST/GET/DELETE /api/grading-requests and POST /api/admin/users/:id/grant-pro enforce RBAC and validation", async () => {
    const { id: studentId, token: studentToken } = mockAuthUser("student", {
      gradingCredits: 2,
    });
    const attemptId = new mongoose.Types.ObjectId();
    const reqId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        status: "submitted",
        skills: ["writing"],
        assignmentId: null,
      }),
    } as never);
    vi.spyOn(WritingReviewModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(UserModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: studentId,
      gradingCredits: 1,
    } as never);
    vi.spyOn(TeacherGradingRequestModel, "create").mockResolvedValueOnce({
      _id: reqId,
      studentId,
      attemptId,
      skill: "writing",
      status: "queued",
      creditsUsed: 1,
    } as never);

    const createRes = await fetch(`${baseUrl}/api/grading-requests`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studentToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ attemptId: attemptId.toString(), skill: "writing" }),
    });
    expect(createRes.status).toBe(201);

    // Non-admin blocked from /api/admin/users/:id/grant-pro
    const deniedGrant = await fetch(
      `${baseUrl}/api/admin/users/${studentId.toString()}/grant-pro`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${studentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode: "trial", trialDays: 7 }),
      }
    );
    expect(deniedGrant.status).toBe(403);

    // Admin allowed on /api/admin/users/:id/grant-pro
    const { token: adminToken } = mockAuthUser("admin");
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([{ _id: studentId, role: "student" }]),
      }),
    } as never);
    vi.spyOn(SubscriptionModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(SubscriptionModel, "findOneAndUpdate").mockResolvedValueOnce({} as never);
    vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);

    const okGrant = await fetch(
      `${baseUrl}/api/admin/users/${studentId.toString()}/grant-pro`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ mode: "trial", trialDays: 7 }),
      }
    );
    expect(okGrant.status).toBe(200);
  });

  it("GET /api/grading-requests/me and DELETE /api/grading-requests/:id list and cancel student grading requests with credit refund", async () => {
    const { id: studentId, token: studentToken } = mockAuthUser("student", {
      gradingCredits: 1,
    });
    const attemptId = new mongoose.Types.ObjectId();
    const reqId = new mongoose.Types.ObjectId();

    const findSpy = vi.spyOn(TeacherGradingRequestModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        limit: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([
            {
              _id: reqId,
              studentId,
              attemptId,
              skill: "writing",
              status: "queued",
              creditsUsed: 1,
            },
          ]),
        }),
      }),
    } as never);

    const listRes = await fetch(
      `${baseUrl}/api/grading-requests/me?attemptId=${attemptId.toString()}`,
      { headers: { Authorization: `Bearer ${studentToken}` } }
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      success: boolean;
      data: Array<{ _id: string; skill: string; status: string }>;
    };
    expect(listBody.success).toBe(true);
    expect(listBody.data).toHaveLength(1);
    expect(listBody.data[0]?.skill).toBe("writing");
    expect(findSpy).toHaveBeenCalledWith({
      studentId,
      attemptId,
    });

    vi.spyOn(TeacherGradingRequestModel, "findOne").mockReturnValueOnce({
      select: () => ({ lean: async () => ({ attemptId, skill: "writing" }) }),
    } as never);
    vi.spyOn(GradingClaimModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(TeacherGradingRequestModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: reqId,
      studentId,
      attemptId,
      skill: "writing",
      status: "cancelled",
      creditsUsed: 1,
    } as never);
    const refundSpy = vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);

    const delRes = await fetch(`${baseUrl}/api/grading-requests/${reqId.toString()}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as {
      success: boolean;
      data: { status: string };
    };
    expect(delBody.success).toBe(true);
    expect(delBody.data.status).toBe("cancelled");
    expect(refundSpy).toHaveBeenCalledWith(
      { _id: studentId },
      { $inc: { gradingCredits: 1 } }
    );

    // Non-student blocked from /api/grading-requests/me and DELETE
    const { token: teacherToken } = mockAuthUser("teacher");
    const deniedGet = await fetch(`${baseUrl}/api/grading-requests/me`, {
      headers: { Authorization: `Bearer ${teacherToken}` },
    });
    expect(deniedGet.status).toBe(403);
    const deniedDel = await fetch(`${baseUrl}/api/grading-requests/${reqId.toString()}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${teacherToken}` },
    });
    expect(deniedDel.status).toBe(403);
  });
});
