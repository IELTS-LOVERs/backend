import crypto from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnauthorizedError } from "../../common/errors/AppError.js";
import * as authMiddleware from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { UserModel } from "../users/user.model.js";
import { BillingPlanModel } from "./billing-plan.model.js";
import { PaymentOrderModel } from "./payment-order.model.js";
import { PaymentWebhookEventModel } from "./payment-webhook-event.model.js";
import { SubscriptionModel } from "./subscription.model.js";
import { TeacherGradingRequestModel } from "./teacher-grading-request.model.js";
import {
  matchAndActivateOrderFromTransfer,
  parseVietnamTransactionDate,
  processSepayWebhook,
  verifySepayWebhookAuth,
  type SepayWebhookPayload,
} from "./sepay.service.js";

function signHmac(secret: string, timestamp: string, rawBody: Buffer): string {
  const hex = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");
  return `sha256=${hex}`;
}

function makeWebhookReq(
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
  includeRawBody = true
) {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const lowerHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    rawBody: includeRawBody ? raw : undefined,
    body: payload,
    get(name: string) {
      return lowerHeaders[name.toLowerCase()];
    },
  };
}

describe("verifySepayWebhookAuth (fail-closed)", () => {
  const origMode = env.SEPAY_WEBHOOK_AUTH_MODE;
  const origSecret = env.SEPAY_WEBHOOK_SECRET;
  const origApiKey = env.SEPAY_API_KEY;
  const origTolerance = env.SEPAY_WEBHOOK_TOLERANCE_SECONDS;

  beforeEach(() => {
    env.SEPAY_WEBHOOK_AUTH_MODE = "hmac";
    env.SEPAY_WEBHOOK_SECRET = "test-sepay-hmac-secret-32bytes-min";
    env.SEPAY_API_KEY = "test-sepay-api-key";
    env.SEPAY_WEBHOOK_TOLERANCE_SECONDS = 300;
  });

  afterEach(() => {
    env.SEPAY_WEBHOOK_AUTH_MODE = origMode;
    env.SEPAY_WEBHOOK_SECRET = origSecret;
    env.SEPAY_API_KEY = origApiKey;
    env.SEPAY_WEBHOOK_TOLERANCE_SECONDS = origTolerance;
    vi.restoreAllMocks();
  });

  it("rejects with 401 WEBHOOK_SIGNATURE_INVALID when SEPAY_WEBHOOK_SECRET is empty even in NODE_ENV=test", () => {
    env.SEPAY_WEBHOOK_SECRET = "";
    const ts = String(Math.floor(Date.now() / 1000));
    const req = makeWebhookReq({ id: 1 }, { "x-sepay-timestamp": ts, "x-sepay-signature": "sha256=deadbeef" });

    expect(() => verifySepayWebhookAuth(req as never)).toThrow(UnauthorizedError);
    try {
      verifySepayWebhookAuth(req as never);
    } catch (err) {
      expect((err as UnauthorizedError).errorCode).toBe("WEBHOOK_SIGNATURE_INVALID");
    }
  });

  it("rejects missing rawBody, invalid HMAC signature, or stale timestamp (> tolerance)", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = { id: 123, transferAmount: 199000 };
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const ts = String(nowSec);
    const validSig = signHmac(env.SEPAY_WEBHOOK_SECRET, ts, raw);

    // Missing rawBody
    expect(() =>
      verifySepayWebhookAuth(
        makeWebhookReq(payload, { "x-sepay-timestamp": ts, "x-sepay-signature": validSig }, false) as never
      )
    ).toThrow(UnauthorizedError);

    // Wrong signature
    expect(() =>
      verifySepayWebhookAuth(
        makeWebhookReq(payload, {
          "x-sepay-timestamp": ts,
          "x-sepay-signature": `sha256=${"0".repeat(64)}`,
        }) as never
      )
    ).toThrow(UnauthorizedError);

    // Expired timestamp (> 300s)
    const staleTs = String(nowSec - 301);
    const staleSig = signHmac(env.SEPAY_WEBHOOK_SECRET, staleTs, raw);
    expect(() =>
      verifySepayWebhookAuth(
        makeWebhookReq(payload, { "x-sepay-timestamp": staleTs, "x-sepay-signature": staleSig }) as never
      )
    ).toThrow(UnauthorizedError);

    // Valid signature within tolerance passes
    expect(() =>
      verifySepayWebhookAuth(
        makeWebhookReq(payload, { "x-sepay-timestamp": ts, "x-sepay-signature": validSig }) as never
      )
    ).not.toThrow();
  });

  it("supports apikey mode and fails closed when SEPAY_API_KEY is empty or mismatched", () => {
    env.SEPAY_WEBHOOK_AUTH_MODE = "apikey";
    const reqValid = makeWebhookReq({ id: 1 }, { authorization: `Apikey ${env.SEPAY_API_KEY}` });
    expect(() => verifySepayWebhookAuth(reqValid as never)).not.toThrow();

    const reqBad = makeWebhookReq({ id: 1 }, { authorization: "Apikey wrong-key" });
    expect(() => verifySepayWebhookAuth(reqBad as never)).toThrow(UnauthorizedError);

    env.SEPAY_API_KEY = "";
    expect(() => verifySepayWebhookAuth(reqValid as never)).toThrow(UnauthorizedError);
  });
});

describe("parseVietnamTransactionDate", () => {
  it("parses YYYY-MM-DD HH:mm:ss explicitly in Asia/Ho_Chi_Minh (UTC+7)", () => {
    const parsed = parseVietnamTransactionDate("2026-12-08 00:30:00");
    expect(parsed?.toISOString()).toBe("2026-12-07T17:30:00.000Z");
  });
});

describe("processSepayWebhook (idempotency, matching, concurrency, DB errors)", () => {
  const origAcc = env.SEPAY_ACCOUNT_NUMBER;

  beforeEach(() => {
    env.SEPAY_ACCOUNT_NUMBER = "0123456789";
  });

  afterEach(() => {
    env.SEPAY_ACCOUNT_NUMBER = origAcc;
    vi.restoreAllMocks();
  });

  function basePayload(overrides: Partial<SepayWebhookPayload> = {}): SepayWebhookPayload {
    return {
      id: 90001,
      gateway: "MBBank",
      transactionDate: "2026-12-08 10:00:00",
      accountNumber: "0123456789",
      code: "ILABCD1234",
      content: "ILABCD1234",
      transferType: "in",
      transferAmount: 199000,
      referenceCode: "FT263420001",
      ...overrides,
    };
  }

  it("propagates transient DB errors prior to persisting PaymentWebhookEvent so SePay retries (5xx)", async () => {
    vi.spyOn(PaymentWebhookEventModel, "create").mockRejectedValueOnce(
      new Error("MongoDB connection timeout")
    );

    await expect(processSepayWebhook(basePayload())).rejects.toThrow("MongoDB connection timeout");
  });

  it("returns stored verdict with duplicate=true on replay of an existing eventId without re-activating", async () => {
    vi.spyOn(PaymentWebhookEventModel, "create").mockRejectedValueOnce({ code: 11000 });
    vi.spyOn(PaymentWebhookEventModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        provider: "sepay",
        eventId: "90001",
        verdict: false,
        status: "unmatched",
      }),
    } as never);
    const orderSpy = vi.spyOn(PaymentOrderModel, "findOne");

    const res = await processSepayWebhook(basePayload());
    expect(res).toEqual({ success: false, duplicate: true });
    expect(orderSpy).not.toHaveBeenCalled();
  });

  it("activates PRO subscription atomically with cumulative endAt, updates User, invalidates cache, and stores referenceCode", async () => {
    const userId = new mongoose.Types.ObjectId();
    const planId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const txDate = new Date("2026-12-08T03:00:00.000Z"); // 2026-12-08 10:00:00 +07:00
    const expiresAt = new Date("2026-12-08T03:15:00.000Z");
    const existingEnd = new Date("2026-12-20T00:00:00.000Z");

    const orderDoc = {
      _id: orderId,
      orderCode: "ILABCD1234",
      userId,
      itemType: "plan",
      itemId: "PRO_1M",
      planId,
      planCode: "PRO_1M",
      amountVnd: 199000,
      status: "pending",
      expiresAt,
    };

    const eventCreateSpy = vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValueOnce({
      status: "received",
      verdict: false,
    } as never);
    const eventUpdateSpy = vi
      .spyOn(PaymentWebhookEventModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce(orderDoc as never);
    vi.spyOn(PaymentOrderModel, "findOneAndUpdate").mockResolvedValueOnce({
      ...orderDoc,
      status: "paid",
      paidAt: txDate,
      paidSource: "webhook",
      sepayTransactionId: "90001",
      referenceCode: "FT263420001",
    } as never);
    vi.spyOn(BillingPlanModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        _id: planId,
        code: "PRO_1M",
        type: "subscription",
        durationDays: 30,
        priceVnd: 199000,
      }),
    } as never);
    vi.spyOn(SubscriptionModel, "findOne").mockResolvedValueOnce({
      userId,
      planCode: "PRO_1M",
      endAt: existingEnd,
      status: "active",
      history: [],
    } as never);
    const subUpsertSpy = vi.spyOn(SubscriptionModel, "findOneAndUpdate").mockResolvedValueOnce({
      userId,
      endAt: new Date("2027-01-19T00:00:00.000Z"),
    } as never);
    const userUpdateSpy = vi.spyOn(UserModel, "updateOne").mockResolvedValueOnce({} as never);
    const invCacheSpy = vi.spyOn(authMiddleware, "invalidateAuthUserCache");

    const result = await processSepayWebhook(basePayload());

    expect(result).toEqual({ success: true });
    expect(subUpsertSpy).toHaveBeenCalledTimes(1);
    const subUpdateArg = subUpsertSpy.mock.calls[0]?.[1] as { $set: { endAt: Date } };
    expect(subUpdateArg.$set.endAt.toISOString()).toBe("2027-01-19T00:00:00.000Z");
    expect(userUpdateSpy).toHaveBeenCalledWith(
      { _id: userId },
      expect.objectContaining({
        $set: expect.objectContaining({
          accountTier: "premium",
          proExpiresAt: new Date("2027-01-19T00:00:00.000Z"),
        }),
      })
    );
    expect(invCacheSpy).toHaveBeenCalledWith(userId.toString());
    expect(eventCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "sepay",
        eventId: "90001",
        verdict: false,
        status: "received",
        referenceCode: "FT263420001",
        accountLast4: "6789",
      })
    );
    expect(eventUpdateSpy).toHaveBeenCalledWith(
      { provider: "sepay", eventId: "90001", status: "received" },
      {
        $set: expect.objectContaining({
          verdict: true,
          status: "processed",
          orderCode: "ILABCD1234",
        }),
      }
    );
  });

  it("never regex-parses payload.content when payload.code is empty, and returns { success: false }", async () => {
    vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValueOnce({
      status: "received",
      verdict: false,
    } as never);
    const updateSpy = vi
      .spyOn(PaymentWebhookEventModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    const orderSpy = vi.spyOn(PaymentOrderModel, "findOne");

    const res = await processSepayWebhook(
      basePayload({
        code: null,
        content: "ILABCD1234 tra tien pro",
      })
    );

    expect(res).toEqual({ success: false });
    expect(orderSpy).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledWith(
      { provider: "sepay", eventId: "90001", status: "received" },
      expect.objectContaining({
        $set: expect.objectContaining({ verdict: false, status: "unmatched" }),
      })
    );
  });

  it("marks order amount_mismatch and returns { success: false } without unlocking on wrong transferAmount", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const orderDoc = {
      _id: orderId,
      orderCode: "ILABCD1234",
      userId,
      itemType: "plan",
      itemId: "PRO_1M",
      amountVnd: 199000,
      status: "pending",
      expiresAt: new Date("2026-12-08T03:15:00.000Z"),
    };

    vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValueOnce({
      status: "received",
      verdict: false,
    } as never);
    vi.spyOn(PaymentWebhookEventModel, "updateOne").mockResolvedValueOnce({
      modifiedCount: 1,
    } as never);
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce(orderDoc as never);
    const mismatchSpy = vi
      .spyOn(PaymentOrderModel, "updateOne")
      .mockResolvedValueOnce({} as never);
    const userSpy = vi.spyOn(UserModel, "updateOne");

    const res = await processSepayWebhook(basePayload({ transferAmount: 150000 }));

    expect(res).toEqual({ success: false });
    expect(mismatchSpy).toHaveBeenCalledWith(
      { _id: orderId, status: "pending" },
      expect.objectContaining({
        $set: expect.objectContaining({ status: "amount_mismatch" }),
      })
    );
    expect(userSpy).not.toHaveBeenCalled();
  });

  it("only activates once when two distinct transactions race on the same pending order", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const orderDoc = {
      _id: orderId,
      orderCode: "ILABCD1234",
      userId,
      itemType: "plan",
      itemId: "GRADING_1",
      planCode: "GRADING_1",
      amountVnd: 79000,
      status: "pending",
      expiresAt: new Date("2026-12-08T03:15:00.000Z"),
    };

    vi.spyOn(PaymentWebhookEventModel, "create").mockResolvedValue({} as never);
    vi.spyOn(PaymentWebhookEventModel, "updateOne").mockResolvedValue({} as never);
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValue(orderDoc as never);
    vi.spyOn(PaymentOrderModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ ...orderDoc, status: "paid" } as never) // winner
      .mockResolvedValueOnce(null as never); // loser
    vi.spyOn(BillingPlanModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        code: "GRADING_1",
        type: "grading_pack",
        gradingCredits: 1,
        priceVnd: 79000,
      }),
    } as never);
    const creditSpy = vi.spyOn(UserModel, "updateOne").mockResolvedValue({} as never);
    vi.spyOn(TeacherGradingRequestModel, "findOne");

    const [r1, r2] = await Promise.all([
      processSepayWebhook(basePayload({ id: 91001, transferAmount: 79000 })),
      processSepayWebhook(basePayload({ id: 91002, transferAmount: 79000 })),
    ]);

    expect([r1.success, r2.success].sort()).toEqual([false, true]);
    expect(creditSpy).toHaveBeenCalledTimes(1);
    expect(creditSpy).toHaveBeenCalledWith(
      { _id: userId, creditedGradingOrderIds: { $ne: orderId } },
      { $inc: { gradingCredits: 1 }, $addToSet: { creditedGradingOrderIds: orderId } }
    );
  });

  it("resumes delivery when a paid order is retried after a credit write failed", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const pending = {
      _id: orderId, userId, orderCode: "ILABCD1234", itemType: "plan",
      itemId: "GRADING_1", amountVnd: 79000, status: "pending",
      expiresAt: new Date("2026-12-08T03:15:00.000Z"),
    };
    const paid = { ...pending, status: "paid", sepayTransactionId: "91003", fulfillmentPending: true };
    vi.spyOn(PaymentOrderModel, "findOne")
      .mockResolvedValueOnce(pending as never)
      .mockResolvedValueOnce(paid as never);
    vi.spyOn(PaymentOrderModel, "findOneAndUpdate").mockResolvedValueOnce(paid as never);
    const markFulfilled = vi.spyOn(PaymentOrderModel, "updateOne").mockResolvedValue({} as never);
    vi.spyOn(BillingPlanModel, "findOne").mockReturnValue({
      lean: async () => ({ type: "grading_pack", gradingCredits: 1 }),
    } as never);
    vi.spyOn(UserModel, "updateOne")
      .mockRejectedValueOnce(new Error("temporary database disconnect"))
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    const transfer = {
      source: "webhook" as const, providerTxnId: "91003", code: pending.orderCode,
      transferType: "in", transferAmount: 79000,
      accountNumber: "1234567890", subAccount: env.SEPAY_ACCOUNT_NUMBER,
      transactionDate: "2026-12-08 10:06:00",
    };

    await expect(matchAndActivateOrderFromTransfer(transfer)).rejects.toThrow("temporary database disconnect");
    expect(markFulfilled).not.toHaveBeenCalled();
    await expect(matchAndActivateOrderFromTransfer(transfer)).resolves.toMatchObject({ verdict: true });
    expect(markFulfilled).toHaveBeenCalledWith(
      { _id: orderId, status: "paid", fulfillmentPending: true },
      { $unset: { fulfillmentPending: 1 } }
    );
  });

  it("inserts PaymentWebhookEventModel with status='received' FIRST, then updates to processed/unmatched after matching", async () => {
    const callOrder: string[] = [];
    vi.spyOn(PaymentWebhookEventModel, "create").mockImplementationOnce((async () => {
      callOrder.push("event.create");
      return { verdict: false, status: "received" } as never;
    }) as never);
    vi.spyOn(PaymentOrderModel, "findOne").mockImplementationOnce((async () => {
      callOrder.push("order.findOne");
      return null as never;
    }) as never);
    const updateSpy = vi
      .spyOn(PaymentWebhookEventModel, "updateOne")
      .mockImplementationOnce((async () => {
        callOrder.push("event.updateOne");
        return { modifiedCount: 1 } as never;
      }) as never);

    const res = await processSepayWebhook(basePayload());
    expect(res).toEqual({ success: false });
    expect(callOrder).toEqual(["event.create", "order.findOne", "event.updateOne"]);
    expect(updateSpy).toHaveBeenCalledWith(
      { provider: "sepay", eventId: "90001", status: "received" },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: "unmatched",
          verdict: false,
          orderCode: "ILABCD1234",
          error: "order_not_found",
        }),
      })
    );
  });

  it("recovers cleanly on 11000 when existing event has status='received' and order was already paid by same providerTxnId", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    vi.spyOn(PaymentWebhookEventModel, "create").mockRejectedValueOnce({ code: 11000 });
    vi.spyOn(PaymentWebhookEventModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        provider: "sepay",
        eventId: "90001",
        status: "received",
        verdict: false,
      }),
    } as never);
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
      _id: orderId,
      orderCode: "ILABCD1234",
      userId,
      amountVnd: 199000,
      status: "paid",
      paidSource: "webhook",
      sepayTransactionId: "90001",
      paidAt: new Date("2026-12-08T03:00:00.000Z"),
      referenceCode: "FT263420001",
    } as never);
    const updateSpy = vi
      .spyOn(PaymentWebhookEventModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const res = await processSepayWebhook(basePayload());
    expect(res).toEqual({ success: true });
    expect(updateSpy).toHaveBeenCalledWith(
      { provider: "sepay", eventId: "90001", status: "received" },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: "processed",
          verdict: true,
          orderCode: "ILABCD1234",
        }),
      })
    );
  });

  it("handles non-string payload fields safely without throwing ValidationError or TypeError", async () => {
    const createSpy = vi
      .spyOn(PaymentWebhookEventModel, "create")
      .mockResolvedValueOnce({} as never);
    const updateSpy = vi
      .spyOn(PaymentWebhookEventModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    const malformedPayload = {
      id: 95555,
      transactionDate: "2026-12-08 10:00:00",
      accountNumber: { bad: true },
      subAccount: 123456,
      code: { $ne: "" },
      referenceCode: ["FT1"],
      transferType: 999,
      transferAmount: 199000,
    } as unknown as SepayWebhookPayload;

    const res = await processSepayWebhook(malformedPayload);
    expect(res).toEqual({ success: false });
    expect(createSpy).toHaveBeenCalledTimes(1);
    const createdDoc = createSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(createdDoc.code).toBeUndefined();
    expect(createdDoc.referenceCode).toBeUndefined();
    expect(createdDoc.transferType).toBeUndefined();
    expect(createdDoc.accountLast4).toBeUndefined();
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces strict isSameTransferFromOtherChannel rules across admin, empty referenceCode, and mismatched paidAt", async () => {
    const basePaidAt = new Date("2026-12-08T03:00:00.000Z"); // 10:00:00 +07:00

    // 1. paidSource === "admin" must NEVER be treated as same transfer
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      orderCode: "ILADM01",
      status: "paid",
      paidSource: "admin",
      amountVnd: 199000,
      referenceCode: "FT111",
      paidAt: basePaidAt,
    } as never);
    const adminDup = await matchAndActivateOrderFromTransfer({
      source: "webhook",
      providerTxnId: "tx-adm",
      code: "ILADM01",
      transferType: "in",
      transferAmount: 199000,
      accountNumber: "0123456789",
      referenceCode: "FT111",
      transactionDate: "2026-12-08 10:00:00",
    });
    expect(adminDup).toMatchObject({ verdict: false, status: "duplicate_transfer" });

    // 2. Empty referenceCode on order or incoming must NEVER match
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      orderCode: "ILNOREF",
      status: "paid",
      paidSource: "reconciliation",
      amountVnd: 199000,
      referenceCode: "",
      paidAt: basePaidAt,
    } as never);
    const noRefDup = await matchAndActivateOrderFromTransfer({
      source: "webhook",
      providerTxnId: "tx-noref",
      code: "ILNOREF",
      transferType: "in",
      transferAmount: 199000,
      accountNumber: "0123456789",
      referenceCode: "FT222",
      transactionDate: "2026-12-08 10:00:00",
    });
    expect(noRefDup).toMatchObject({ verdict: false, status: "duplicate_transfer" });

    // 3. Mismatched txDate vs paidAt must NEVER match even if referenceCode equals
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      orderCode: "ILFAR",
      status: "paid",
      paidSource: "reconciliation",
      amountVnd: 199000,
      referenceCode: "FT333",
      paidAt: new Date("2026-12-07T03:00:00.000Z"),
    } as never);
    const farDateDup = await matchAndActivateOrderFromTransfer({
      source: "webhook",
      providerTxnId: "tx-far",
      code: "ILFAR",
      transferType: "in",
      transferAmount: 199000,
      accountNumber: "0123456789",
      referenceCode: "FT333",
      transactionDate: "2026-12-08 10:00:00",
    });
    expect(farDateDup).toMatchObject({ verdict: false, status: "duplicate_transfer" });

    // 4. Genuine cross-channel match (webhook vs reconciliation, equal non-empty ref, same amount, close paidAt)
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      orderCode: "ILMATCH",
      status: "paid",
      paidSource: "reconciliation",
      amountVnd: 199000,
      referenceCode: "FT444",
      paidAt: basePaidAt,
    } as never);
    const matched = await matchAndActivateOrderFromTransfer({
      source: "webhook",
      providerTxnId: "tx-match",
      code: "ILMATCH",
      transferType: "in",
      transferAmount: 199000,
      accountNumber: "0123456789",
      referenceCode: "FT444",
      transactionDate: "2026-12-08 10:01:00",
    });
    expect(matched).toEqual({
      verdict: true,
      status: "processed",
      orderCode: "ILMATCH",
    });
  });

  it("handles multi-process duplicate eventId race without overwriting processed verdict when findOneAndUpdate returns null", async () => {
    const orderId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const orderDoc = {
      _id: orderId,
      orderCode: "ILRACE01",
      userId,
      itemType: "plan",
      itemId: "PRO_1M",
      amountVnd: 199000,
      status: "pending",
      expiresAt: new Date("2026-12-08T03:15:00.000Z"),
    };

    // Simulate process B encountering E11000 while process A still has status="received",
    // then losing findOneAndUpdate because process A just marked the order paid with the same eventId.
    vi.spyOn(PaymentWebhookEventModel, "create").mockRejectedValueOnce({ code: 11000 });
    vi.spyOn(PaymentWebhookEventModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        provider: "sepay",
        eventId: "99901",
        status: "received",
        verdict: false,
      }),
    } as never);
    vi.spyOn(PaymentOrderModel, "findOne").mockResolvedValueOnce(orderDoc as never);
    vi.spyOn(PaymentOrderModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    vi.spyOn(PaymentOrderModel, "findById").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        ...orderDoc,
        status: "paid",
        sepayTransactionId: "99901",
      }),
    } as never);
    const updateSpy = vi
      .spyOn(PaymentWebhookEventModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 0 } as never);

    const res = await processSepayWebhook(
      basePayload({ id: 99901, code: "ILRACE01", transferAmount: 199000 })
    );

    expect(res).toEqual({ success: true });
    expect(updateSpy).toHaveBeenCalledWith(
      { provider: "sepay", eventId: "99901", status: "received" },
      expect.objectContaining({
        $set: expect.objectContaining({
          verdict: true,
          status: "processed",
          orderCode: "ILRACE01",
        }),
      })
    );
  });
});
