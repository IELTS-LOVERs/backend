import { logger } from "../../common/utils/logger.js";
import { env } from "../../config/env.js";
import { SepayReconcileCursorModel } from "./sepay-reconcile-cursor.model.js";
import { SepayReconciledTxnModel } from "./sepay-reconciled-txn.model.js";
import { matchAndActivateOrderFromTransfer } from "./sepay.service.js";

const RECONCILE_INTERVAL_MS = 20 * 60 * 1000;
const RECONCILE_PER_PAGE = 100;
let reconcileTimer: ReturnType<typeof setInterval> | null = null;
let reconcileRun: Promise<{ skipped?: boolean; processed: number }> | null = null;

interface SepayApiTransaction {
  id: string;
  transaction_date?: string;
  account_number?: string;
  va?: string | null;
  sub_account?: string | null;
  amount_in?: string | number;
  amount_out?: string | number;
  reference_number?: string | null;
  code?: string | null;
}

interface SepayApiListResponse {
  transactions?: SepayApiTransaction[];
  data?: SepayApiTransaction[];
  meta?: { pagination?: { has_more?: boolean } };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchTransactionsPageWithBackoff(
  url: string,
  token: string,
  fetchFn: typeof fetch
): Promise<{ txns: SepayApiTransaction[]; hasMore: boolean }> {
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
    const txns = body.data ?? body.transactions;
    if (!Array.isArray(txns)) throw new Error("SePay API returned an invalid transaction list");
    return {
      txns,
      hasMore: body.meta?.pagination?.has_more ?? txns.length >= RECONCILE_PER_PAGE,
    };
  }

  throw new Error("SePay API did not return a transaction list");
}

async function reconcileTransactions(
  fetchFn: typeof fetch = fetch
): Promise<{ skipped?: boolean; processed: number }> {
  if (!env.SEPAY_API_TOKEN) {
    return { skipped: true, processed: 0 };
  }

  const baseUrl = env.SEPAY_API_BASE_URL.replace(/\/+$/, "");
  let processed = 0;

  try {
    const cursor = await SepayReconcileCursorModel.findOne({ key: "default" }).lean();
    let lastApiTxnId = cursor?.lastApiTxnId;
    const fromDate = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    for (let page = 1; ; page += 1) {
      const prevPageLastTxnId = lastApiTxnId;
      const query = new URLSearchParams({ per_page: String(RECONCILE_PER_PAGE) });
      if (cursor?.lastApiTxnId) {
        query.set("since_id", cursor.lastApiTxnId);
      } else {
        query.set("transaction_date_from", fromDate);
      }
      query.set("transaction_date_sort", "asc");
      query.set("page", String(page));

      const { txns, hasMore } = await fetchTransactionsPageWithBackoff(
        `${baseUrl}/transactions?${query.toString()}`,
        env.SEPAY_API_TOKEN,
        fetchFn
      );

      const txnIds = txns.map((tx) => String(tx.id ?? "").trim());
      const reconciled = txns.length > 0
        ? await SepayReconciledTxnModel.find({ apiTxnId: { $in: txnIds } }).select("apiTxnId").lean()
        : [];
      const processedIds = new Set(reconciled.map((item) => item.apiTxnId));
      const ledgerWrites: Parameters<typeof SepayReconciledTxnModel.bulkWrite>[0] = [];

      for (const tx of txns) {
        const apiTxnId = String(tx.id ?? "").trim();
        if (!apiTxnId) continue;

        if (processedIds.has(apiTxnId)) {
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
              subAccount: tx.va ?? tx.sub_account,
              referenceCode: tx.reference_number,
              transactionDate: tx.transaction_date,
            })
          : { verdict: false, status: "unmatched" as const };

        ledgerWrites.push({
          updateOne: {
            filter: { apiTxnId },
            update: { $setOnInsert: {
              apiTxnId,
              ...(outcome.orderCode ? { orderCode: outcome.orderCode } : {}),
              ...(tx.reference_number ? { referenceCode: tx.reference_number } : {}),
              status: outcome.status,
              processedAt: new Date(),
            } },
            upsert: true,
          },
        });

        if (outcome.status === "duplicate_transfer") {
          logger.warn("billing.sepay_reconcile_duplicate_transfer", {
            orderCode: outcome.orderCode,
            referenceCode: tx.reference_number ?? undefined,
          });
        }
        if (outcome.verdict) {
          processed += 1;
        }
        processedIds.add(apiTxnId);
        lastApiTxnId = apiTxnId;
      }
      if (ledgerWrites.length) {
        await SepayReconciledTxnModel.bulkWrite(ledgerWrites, { ordered: false });
      }

      if (!hasMore) break;
      if (!lastApiTxnId || lastApiTxnId === prevPageLastTxnId) {
        throw new Error("SePay pagination did not advance");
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

export function runSepayReconcileOnce(
  fetchFn: typeof fetch = fetch
): Promise<{ skipped?: boolean; processed: number }> {
  reconcileRun ??= reconcileTransactions(fetchFn).finally(() => {
    reconcileRun = null;
  });
  return reconcileRun;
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
