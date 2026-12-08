import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { SepayReconcileCursorModel } from "./sepay-reconcile-cursor.model.js";
import { SepayReconciledTxnModel } from "./sepay-reconciled-txn.model.js";
import { matchAndActivateOrderFromTransfer } from "./sepay.service.js";

const RECONCILE_INTERVAL_MS = 20 * 60 * 1000;
const RECONCILE_PER_PAGE = 100;
const MAX_RECONCILE_PAGES = 50;
let reconcileTimer: ReturnType<typeof setInterval> | null = null;

interface SepayApiTransaction {
  id: string;
  transaction_date?: string;
  account_number?: string;
  sub_account?: string | null;
  amount_in?: string | number;
  amount_out?: string | number;
  reference_number?: string | null;
  code?: string | null;
}

interface SepayApiListResponse {
  transactions?: SepayApiTransaction[];
  data?: SepayApiTransaction[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchTransactionsPageWithBackoff(
  url: string,
  token: string,
  fetchFn: typeof fetch
): Promise<SepayApiTransaction[]> {
  let delayMs = 500;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await fetchFn(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });

    if (res.status === 429 && attempt < 2) {
      await sleep(delayMs);
      delayMs *= 2;
      continue;
    }

    if (!res.ok) {
      throw new Error(`SePay API returned HTTP ${res.status}`);
    }

    const body = (await res.json()) as SepayApiListResponse;
    return body.transactions ?? body.data ?? [];
  }

  return [];
}

export async function runSepayReconcileOnce(
  fetchFn: typeof fetch = fetch
): Promise<{ skipped?: boolean; processed: number }> {
  if (!env.SEPAY_API_TOKEN) {
    return { skipped: true, processed: 0 };
  }

  const baseUrl = env.SEPAY_API_BASE_URL.replace(/\/+$/, "");
  const cursor = await SepayReconcileCursorModel.findOne({ key: "default" }).lean();
  let lastApiTxnId = cursor?.lastApiTxnId;
  let processed = 0;

  try {
    const fromDate = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    for (let page = 0; page < MAX_RECONCILE_PAGES; page += 1) {
      const prevPageLastTxnId = lastApiTxnId;
      const query = new URLSearchParams({ per_page: String(RECONCILE_PER_PAGE) });
      if (lastApiTxnId) {
        query.set("since_id", lastApiTxnId);
      } else {
        query.set("transaction_date_from", fromDate);
      }

      const txns = await fetchTransactionsPageWithBackoff(
        `${baseUrl}/transactions?${query.toString()}`,
        env.SEPAY_API_TOKEN,
        fetchFn
      );

      if (txns.length === 0) {
        break;
      }

      for (const tx of txns) {
        const apiTxnId = String(tx.id ?? "").trim();
        if (!apiTxnId) continue;

        const alreadyReconciled = await SepayReconciledTxnModel.findOne({ apiTxnId }).lean();
        if (alreadyReconciled) {
          lastApiTxnId = apiTxnId;
          continue;
        }

        const amountIn = Number(tx.amount_in ?? 0);
        const isMoneyIn = Number.isFinite(amountIn) && amountIn > 0;
        const outcome = isMoneyIn
          ? await matchAndActivateOrderFromTransfer({
              source: "reconciliation",
              providerTxnId: apiTxnId,
              code: tx.code,
              transferType: "in",
              transferAmount: amountIn,
              accountNumber: tx.account_number,
              subAccount: tx.sub_account,
              referenceCode: tx.reference_number,
              transactionDate: tx.transaction_date,
            })
          : { verdict: false, status: "unmatched" as const };

        try {
          await SepayReconciledTxnModel.create({
            apiTxnId,
            ...(outcome.orderCode ? { orderCode: outcome.orderCode } : {}),
            ...(tx.reference_number ? { referenceCode: tx.reference_number } : {}),
            status: outcome.status,
            processedAt: new Date(),
          });
        } catch (err: unknown) {
          const code = (err as { code?: number })?.code;
          if (code !== 11000) throw err;
        }

        if (outcome.status === "duplicate_transfer") {
          logger.warn("billing.sepay_reconcile_duplicate_transfer", {
            orderCode: outcome.orderCode,
            referenceCode: tx.reference_number ?? undefined,
          });
        }
        if (outcome.verdict) {
          processed += 1;
        }
        lastApiTxnId = apiTxnId;
      }

      if (txns.length < RECONCILE_PER_PAGE) {
        break;
      }
      if (!lastApiTxnId || lastApiTxnId === prevPageLastTxnId) {
        break;
      }
    }

    await SepayReconcileCursorModel.updateOne(
      { key: "default" },
      {
        $set: {
          ...(lastApiTxnId ? { lastApiTxnId } : {}),
          lastRunAt: new Date(),
        },
        $unset: { lastError: 1 },
      },
      { upsert: true }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await SepayReconcileCursorModel.updateOne(
      { key: "default" },
      {
        $set: {
          ...(lastApiTxnId ? { lastApiTxnId } : {}),
          lastRunAt: new Date(),
          lastError: message.slice(0, 500),
        },
      },
      { upsert: true }
    ).catch(() => {});
    logger.warn("billing.sepay_reconcile_failed", { message });
  }

  return { processed };
}

export function startSepayReconcileJob(): void {
  if (!env.SEPAY_API_TOKEN || env.NODE_ENV === "test" || reconcileTimer) {
    return;
  }
  reconcileTimer = setInterval(() => {
    void runSepayReconcileOnce();
  }, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref();
}

export function stopSepayReconcileJob(): void {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
}
