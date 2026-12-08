import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import { BillingPlanModel } from "./billing-plan.model.js";
import { PaymentOrderModel } from "./payment-order.model.js";
import { SepayReconcileCursorModel } from "./sepay-reconcile-cursor.model.js";
import { SepayReconciledTxnModel } from "./sepay-reconciled-txn.model.js";
import { SubscriptionModel } from "./subscription.model.js";
import { UserModel } from "../users/user.model.js";
import { runSepayReconcileOnce } from "./sepay-reconcile.job.js";

describe("sepay-reconcile.job", () => {
  const origToken = env.SEPAY_API_TOKEN;
  const origBase = env.SEPAY_API_BASE_URL;
  const origAcc = env.SEPAY_ACCOUNT_NUMBER;

  beforeEach(() => {
    env.SEPAY_API_TOKEN = "sepay-test-token";
    env.SEPAY_API_BASE_URL = "https://userapi-sandbox.sepay.vn/v2";
    env.SEPAY_ACCOUNT_NUMBER = "0123456789";
  });

  afterEach(() => {
    env.SEPAY_API_TOKEN = origToken;
    env.SEPAY_API_BASE_URL = origBase;
    env.SEPAY_ACCOUNT_NUMBER = origAcc;
    vi.restoreAllMocks();
  });

  it("no-ops gracefully when SEPAY_API_TOKEN is empty", async () => {
    env.SEPAY_API_TOKEN = "";
    const fetchSpy = vi.fn();
    const res = await runSepayReconcileOnce(fetchSpy as never);
    expect(res).toEqual({ skipped: true, processed: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("polls /transactions?since_id, retries 429, skips already-paid same transfer, and activates missed pending order", async () => {
    const userId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const paidOrderId = new mongoose.Types.ObjectId();

    vi.spyOn(SepayReconcileCursorModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({ key: "default", lastApiTxnId: "uuid-prev" }),
    } as never);
    const cursorUpdateSpy = vi
      .spyOn(SepayReconcileCursorModel, "updateOne")
      .mockResolvedValueOnce({} as never);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ status: 429, ok: false })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: async () => ({
          transactions: [
            {
              id: "uuid-1",
              transaction_date: "2026-12-08 10:05:00",
              account_number: "0123456789",
              amount_in: "199000",
              reference_number: "FT001",
              code: "ILPAID0001",
            },
            {
              id: "uuid-2",
              transaction_date: "2026-12-08 10:06:00",
              account_number: "0123456789",
              amount_in: "199000",
              reference_number: "FT002",
              code: "ILPEND0002",
            },
          ],
        }),
      });

    vi.spyOn(SepayReconciledTxnModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    const reconciledCreateSpy = vi
      .spyOn(SepayReconciledTxnModel, "create")
      .mockResolvedValue({} as never);

    vi.spyOn(PaymentOrderModel, "findOne")
      .mockResolvedValueOnce({
        _id: paidOrderId,
        orderCode: "ILPAID0001",
        status: "paid",
        paidSource: "webhook",
        amountVnd: 199000,
        referenceCode: "FT001",
        paidAt: new Date("2026-12-08T03:05:00.000Z"),
      } as never)
      .mockResolvedValueOnce({
        _id: orderId,
        orderCode: "ILPEND0002",
        userId,
        itemType: "plan",
        itemId: "PRO_1M",
        planCode: "PRO_1M",
        status: "pending",
        amountVnd: 199000,
        expiresAt: new Date("2026-12-08T03:20:00.000Z"),
      } as never);

    vi.spyOn(PaymentOrderModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: orderId,
      orderCode: "ILPEND0002",
      userId,
      itemType: "plan",
      itemId: "PRO_1M",
      planCode: "PRO_1M",
      status: "paid",
      paidSource: "reconciliation",
      paidAt: new Date("2026-12-08T03:06:00.000Z"),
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

    const res = await runSepayReconcileOnce(fetchMock as never);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "https://userapi-sandbox.sepay.vn/v2/transactions?per_page=100&since_id=uuid-prev"
    );
    expect(res.processed).toBe(2); // uuid-1 already paid via webhook (verdict=true idempotent), uuid-2 newly activated
    expect(reconciledCreateSpy).toHaveBeenCalledTimes(2);
    expect(cursorUpdateSpy).toHaveBeenCalledWith(
      { key: "default" },
      expect.objectContaining({
        $set: expect.objectContaining({ lastApiTxnId: "uuid-2" }),
      }),
      { upsert: true }
    );
  });

  it("paginates GET /v2/transactions across multiple pages using since_id until fewer than per_page rows return", async () => {
    vi.spyOn(SepayReconcileCursorModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({ key: "default", lastApiTxnId: "txn-0" }),
    } as never);
    const cursorUpdateSpy = vi
      .spyOn(SepayReconcileCursorModel, "updateOne")
      .mockResolvedValueOnce({} as never);
    vi.spyOn(SepayReconciledTxnModel, "findOne").mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    vi.spyOn(SepayReconciledTxnModel, "create").mockResolvedValue({} as never);

    const page1Txns = Array.from({ length: 100 }, (_, i) => ({
      id: `txn-${i + 1}`,
      transaction_date: "2026-12-08 10:00:00",
      account_number: "0123456789",
      amount_in: "0",
    }));
    const page2Txns = [
      {
        id: "txn-101",
        transaction_date: "2026-12-08 10:01:00",
        account_number: "0123456789",
        amount_in: "0",
      },
      {
        id: "txn-102",
        transaction_date: "2026-12-08 10:02:00",
        account_number: "0123456789",
        amount_in: "0",
      },
    ];

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: async () => ({ transactions: page1Txns }),
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: async () => ({ transactions: page2Txns }),
      });

    await runSepayReconcileOnce(fetchMock as never);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("since_id=txn-0");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("since_id=txn-100");
    expect(cursorUpdateSpy).toHaveBeenCalledWith(
      { key: "default" },
      expect.objectContaining({
        $set: expect.objectContaining({ lastApiTxnId: "txn-102" }),
      }),
      { upsert: true }
    );
  });
});
