import crypto from "node:crypto";
import type { Request } from "express";
import mongoose from "mongoose";
import { UnauthorizedError } from "../../common/errors/AppError.js";
import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { fulfillPaidOrder } from "./billing.service.js";
import { PaymentOrderModel, type PaymentPaidSource } from "./payment-order.model.js";
import { PaymentWebhookEventModel } from "./payment-webhook-event.model.js";

export interface SepayWebhookPayload {
  id: number | string;
  gateway?: string;
  transactionDate?: string;
  accountNumber?: string;
  subAccount?: string | null;
  code?: string | null;
  content?: string | null;
  transferType?: string;
  description?: string | null;
  transferAmount?: number;
  accumulated?: number;
  referenceCode?: string | null;
}

export interface SepayWebhookResult {
  success: boolean;
  duplicate?: boolean;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseTimestampSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return null;
    return num > 1_000_000_000_000 ? Math.floor(num / 1000) : num;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  return Math.floor(parsedMs / 1000);
}

export function verifySepayWebhookAuth(req: Request): void {
  if (env.SEPAY_WEBHOOK_AUTH_MODE === "apikey") {
    if (!env.SEPAY_API_KEY) {
      throw new UnauthorizedError(
        "WEBHOOK_SIGNATURE_INVALID",
        "Xác thực webhook SePay chưa được cấu hình."
      );
    }

    const authHeader = req.get("authorization") ?? "";
    const match = /^Apikey\s+(.+)$/i.exec(authHeader.trim());
    if (!match || !timingSafeStringEqual(match[1].trim(), env.SEPAY_API_KEY)) {
      throw new UnauthorizedError(
        "WEBHOOK_SIGNATURE_INVALID",
        "API key webhook không hợp lệ."
      );
    }
    return;
  }

  // HMAC-SHA256 mode (strictly fail-closed in all environments)
  if (!env.SEPAY_WEBHOOK_SECRET) {
    throw new UnauthorizedError(
      "WEBHOOK_SIGNATURE_INVALID",
      "Xác thực webhook SePay chưa được cấu hình."
    );
  }

  const tsHeader = req.get("x-sepay-timestamp");
  const sigHeader = req.get("x-sepay-signature");
  if (!tsHeader || !sigHeader) {
    throw new UnauthorizedError(
      "WEBHOOK_SIGNATURE_INVALID",
      "Thiếu header xác thực webhook SePay."
    );
  }

  const tsSec = parseTimestampSeconds(tsHeader);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    tsSec === null ||
    Math.abs(nowSec - tsSec) > env.SEPAY_WEBHOOK_TOLERANCE_SECONDS
  ) {
    throw new UnauthorizedError(
      "WEBHOOK_SIGNATURE_INVALID",
      "Timestamp webhook SePay không hợp lệ hoặc đã hết hạn."
    );
  }

  const rawBody = req.rawBody;
  if (!Buffer.isBuffer(rawBody)) {
    throw new UnauthorizedError(
      "WEBHOOK_SIGNATURE_INVALID",
      "Thiếu rawBody để xác thực chữ ký webhook."
    );
  }

  const expectedHex = crypto
    .createHmac("sha256", env.SEPAY_WEBHOOK_SECRET)
    .update(`${tsHeader}.${rawBody.toString("utf8")}`)
    .digest("hex");

  const providedHex = sigHeader
    .trim()
    .replace(/^sha256=/i, "")
    .toLowerCase();

  if (!/^[0-9a-f]{64}$/.test(providedHex)) {
    throw new UnauthorizedError(
      "WEBHOOK_SIGNATURE_INVALID",
      "Định dạng chữ ký webhook không hợp lệ."
    );
  }

  const expectedBuf = Buffer.from(expectedHex, "hex");
  const providedBuf = Buffer.from(providedHex, "hex");
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    throw new UnauthorizedError(
      "WEBHOOK_SIGNATURE_INVALID",
      "Chữ ký webhook SePay không khớp."
    );
  }
}

export function parseVietnamTransactionDate(raw?: string | null): Date | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const vnMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (vnMatch) {
    const [, y, m, d, hh, mm, ss] = vnMatch;
    const parsed = new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}+07:00`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const fallback = new Date(trimmed);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function sanitizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function maskAccountLast4(account?: unknown): string | undefined {
  if (typeof account !== "string") return undefined;
  const trimmed = account.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(-4);
}

export async function matchAndActivateOrderFromTransfer(params: {
  source: PaymentPaidSource;
  providerTxnId: string;
  code?: string | null;
  transferType?: string;
  transferAmount?: number;
  accountNumber?: string | null;
  subAccount?: string | null;
  referenceCode?: string | null;
  transactionDate?: string | null;
}): Promise<{
  verdict: boolean;
  status: "processed" | "unmatched" | "duplicate_transfer";
  orderCode?: string;
  error?: string;
}> {
  const txDate = parseVietnamTransactionDate(params.transactionDate);
  const transferAmount =
    typeof params.transferAmount === "number" && Number.isFinite(params.transferAmount)
      ? params.transferAmount
      : undefined;

  if (params.transferType !== "in" || !txDate || transferAmount === undefined || transferAmount <= 0) {
    return { verdict: false, status: "unmatched", error: "invalid_transfer_metadata" };
  }

  if (env.SEPAY_ACCOUNT_NUMBER) {
    const accStr = sanitizeOptionalString(params.accountNumber) ?? "";
    const subAccStr = sanitizeOptionalString(params.subAccount) ?? "";
    if (accStr !== env.SEPAY_ACCOUNT_NUMBER && subAccStr !== env.SEPAY_ACCOUNT_NUMBER) {
      return { verdict: false, status: "unmatched", error: "account_mismatch" };
    }
  }

  // Strict payload.code matching ONLY (never regex-parse content)
  const matchedOrderCode =
    typeof params.code === "string" ? params.code.trim().toUpperCase() : "";
  if (!matchedOrderCode) {
    return { verdict: false, status: "unmatched", error: "missing_payment_code" };
  }

  const order = await PaymentOrderModel.findOne({ orderCode: matchedOrderCode });
  if (!order) {
    return {
      verdict: false,
      status: "unmatched",
      orderCode: matchedOrderCode,
      error: "order_not_found",
    };
  }

  const cleanReferenceCode = sanitizeOptionalString(params.referenceCode);

  if (order.status === "paid") {
    if (params.providerTxnId && order.sepayTransactionId === params.providerTxnId) {
      if (order.fulfillmentPending) await fulfillPaidOrder(order);
      return {
        verdict: true,
        status: "processed",
        orderCode: order.orderCode,
      };
    }

    const orderRef = sanitizeOptionalString(order.referenceCode) ?? "";
    const incomingRef = cleanReferenceCode ?? "";
    const paidAtMs = order.paidAt ? new Date(order.paidAt).getTime() : NaN;
    const txDateCloseToPaidAt =
      Number.isFinite(paidAtMs) &&
      Math.abs(paidAtMs - txDate.getTime()) <= 5 * 60 * 1000;

    const isCrossChannelSepay =
      (order.paidSource === "webhook" && params.source === "reconciliation") ||
      (order.paidSource === "reconciliation" && params.source === "webhook");

    const isSameTransferFromOtherChannel =
      isCrossChannelSepay &&
      order.amountVnd === transferAmount &&
      orderRef.length > 0 &&
      incomingRef.length > 0 &&
      orderRef === incomingRef &&
      txDateCloseToPaidAt;

    if (isSameTransferFromOtherChannel) {
      if (order.fulfillmentPending) await fulfillPaidOrder(order);
      return {
        verdict: true,
        status: "processed",
        orderCode: order.orderCode,
      };
    }

    return {
      verdict: false,
      status: "duplicate_transfer",
      orderCode: order.orderCode,
      error: "order_already_paid",
    };
  }

  if (order.status !== "pending") {
    return {
      verdict: false,
      status: "unmatched",
      orderCode: order.orderCode,
      error: `order_status_${order.status}`,
    };
  }

  if (transferAmount !== order.amountVnd) {
    await PaymentOrderModel.updateOne(
      { _id: order._id, status: "pending" },
      {
        $set: {
          status: "amount_mismatch",
          note: `Chuyển khoản lệch tiền (${transferAmount} VND != ${order.amountVnd} VND).`,
        },
      }
    );
    return {
      verdict: false,
      status: "unmatched",
      orderCode: order.orderCode,
      error: "amount_mismatch",
    };
  }

  const paidOrder = await PaymentOrderModel.findOneAndUpdate(
    {
      _id: order._id,
      status: "pending",
      expiresAt: { $gt: txDate },
      amountVnd: transferAmount,
    },
    {
      $set: {
        status: "paid",
        paidAt: txDate,
        fulfillmentPending: true,
        paidSource: params.source,
        sepayTransactionId: params.providerTxnId,
        ...(cleanReferenceCode ? { referenceCode: cleanReferenceCode } : {}),
      },
    },
    { returnDocument: "after" }
  );

  if (!paidOrder) {
    const canReload =
      Boolean((PaymentOrderModel.findById as { mock?: unknown })?.mock) ||
      (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db));
    if (canReload) {
      const findQuery = PaymentOrderModel.findById(order._id);
      const reloaded = (
        findQuery && typeof (findQuery as { lean?: unknown }).lean === "function"
          ? await (findQuery as { lean: () => Promise<typeof order | null> }).lean()
          : await (findQuery as unknown as Promise<typeof order | null>)
      );
      if (
        reloaded &&
        reloaded.status === "paid" &&
        reloaded.sepayTransactionId === params.providerTxnId
      ) {
        if (reloaded.fulfillmentPending) await fulfillPaidOrder(reloaded);
        return {
          verdict: true,
          status: "processed",
          orderCode: reloaded.orderCode,
        };
      }
    }
    const expired =
      order.expiresAt && new Date(order.expiresAt).getTime() <= txDate.getTime();
    return {
      verdict: false,
      status: "unmatched",
      orderCode: order.orderCode,
      error: expired ? "order_expired" : "order_race_lost",
    };
  }

  await fulfillPaidOrder(paidOrder);
  return {
    verdict: true,
    status: "processed",
    orderCode: paidOrder.orderCode,
  };
}

const inFlightSepayEvents = new Map<string, Promise<SepayWebhookResult>>();

async function executeSepayWebhook(
  payload: SepayWebhookPayload,
  eventId: string
): Promise<SepayWebhookResult> {
  const cleanCode = sanitizeOptionalString(payload.code);
  const cleanReferenceCode = sanitizeOptionalString(payload.referenceCode);
  const cleanTransferType = sanitizeOptionalString(payload.transferType);
  const cleanTransferAmount =
    typeof payload.transferAmount === "number" && Number.isFinite(payload.transferAmount)
      ? payload.transferAmount
      : undefined;
  const accountRaw =
    typeof payload.accountNumber === "string" && payload.accountNumber.trim()
      ? payload.accountNumber
      : payload.subAccount;
  const accountLast4 = maskAccountLast4(accountRaw);
  const txDate = parseVietnamTransactionDate(payload.transactionDate) ?? undefined;

  // Insert-first idempotency guard: transient DB errors propagate as 5xx so SePay retries.
  try {
    await PaymentWebhookEventModel.create({
      provider: "sepay",
      eventId,
      verdict: false,
      status: "received",
      ...(cleanReferenceCode ? { referenceCode: cleanReferenceCode } : {}),
      ...(accountLast4 ? { accountLast4 } : {}),
      ...(cleanTransferType ? { transferType: cleanTransferType } : {}),
      ...(cleanTransferAmount !== undefined ? { transferAmount: cleanTransferAmount } : {}),
      ...(cleanCode ? { code: cleanCode } : {}),
      ...(txDate ? { transactionDate: txDate } : {}),
      rawPayload: (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>,
      receivedAt: new Date(),
    });
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 11000) {
      const existingEvent = await PaymentWebhookEventModel.findOne({
        provider: "sepay",
        eventId,
      }).lean();
      if (existingEvent && existingEvent.status !== "received") {
        logger.info("billing.sepay_webhook_replay", {
          eventId,
          orderCode: existingEvent.orderCode,
          verdict: existingEvent.verdict,
        });
        return { success: existingEvent.verdict, duplicate: true };
      }
    } else {
      throw err;
    }
  }

  const outcome = await matchAndActivateOrderFromTransfer({
    source: "webhook",
    providerTxnId: eventId,
    code: cleanCode,
    transferType: cleanTransferType,
    transferAmount: cleanTransferAmount,
    accountNumber: typeof payload.accountNumber === "string" ? payload.accountNumber : undefined,
    subAccount: typeof payload.subAccount === "string" ? payload.subAccount : undefined,
    referenceCode: cleanReferenceCode,
    transactionDate: typeof payload.transactionDate === "string" ? payload.transactionDate : undefined,
  });

  const persistedStatus =
    outcome.status === "processed" ? "processed" : "unmatched";

  await PaymentWebhookEventModel.updateOne(
    { provider: "sepay", eventId, status: "received" },
    {
      $set: {
        verdict: outcome.verdict,
        status: persistedStatus,
        ...(outcome.orderCode ? { orderCode: outcome.orderCode } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      },
    }
  );

  logger.info("billing.sepay_webhook_processed", {
    eventId,
    orderCode: outcome.orderCode,
    transferAmount: cleanTransferAmount,
    accountLast4,
    status: persistedStatus,
    verdict: outcome.verdict,
  });

  return { success: outcome.verdict };
}

export async function processSepayWebhook(
  payload: SepayWebhookPayload
): Promise<SepayWebhookResult> {
  const eventId =
    typeof payload.id === "string" ||
    (typeof payload.id === "number" && Number.isFinite(payload.id))
      ? String(payload.id).trim()
      : "";
  if (!eventId) {
    return { success: false };
  }

  const inFlight = inFlightSepayEvents.get(eventId);
  if (inFlight) {
    const firstResult = await inFlight;
    return { success: firstResult.success, duplicate: true };
  }

  const promise = executeSepayWebhook(payload, eventId).finally(() => {
    inFlightSepayEvents.delete(eventId);
  });
  inFlightSepayEvents.set(eventId, promise);
  return promise;
}
