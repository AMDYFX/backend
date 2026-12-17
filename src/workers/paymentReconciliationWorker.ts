import { and, asc, eq, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { payments } from "../db/schema.js";
import { applySettlement } from "../lib/paymentSettlement.js";
import { getLogger } from "../lib/logger.js";
import { recordWorkerPass } from "../lib/workerStatus.js";

const INTERVAL_MS = 60_000;
const MIN_AGE_MS = 2 * 60_000;
// Pending rows with no settlement evidence after this long never settled
// (the response finish callback would have recorded it) and are failed.
const EXPIRY_MS = 30 * 60_000;
const BATCH_SIZE = 100;

let handle: ReturnType<typeof setInterval> | null = null;
let inFlight = false;

export interface ReconcilePendingPaymentsResult {
  resolved: number;
  failed: number;
}

/**
 * Bounded pass over stale pending payments (#191). Transitions use a
 * `status = 'pending'` guard, so reruns and concurrent workers never settle
 * a payment twice.
 *
 * Settlement failures are isolated per payment (#328) so one bad row does not
 * block the rest of the batch; partial completion is reported to the caller.
 */
export async function reconcilePendingPayments(now = Date.now()): Promise<ReconcilePendingPaymentsResult> {
  const rows = await db
    .select()
    .from(payments)
    .where(and(eq(payments.status, "pending"), lt(payments.paidAt, new Date(now - MIN_AGE_MS))))
    .orderBy(asc(payments.paidAt))
    .limit(BATCH_SIZE);

  let resolved = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (row.settlementTxHash) {
        // Authoritative evidence of settlement exists.
        const r = await applySettlement(row.id, {
          status: "settled",
          txHash: row.settlementTxHash,
          network: row.settlementNetwork,
          failureReason: null,
        });
        if (r) resolved++;
      } else if (row.paidAt.getTime() < now - EXPIRY_MS) {
        const r = await applySettlement(row.id, {
          status: "failed",
          txHash: null,
          network: null,
          failureReason: "settlement_unconfirmed",
        });
        if (r) resolved++;
      }
    } catch (err) {
      failed++;
      getLogger().error(
        { event: "payment_reconcile_row_failed", paymentId: row.id, err },
        "payment reconciliation failed for row",
      );
    }
  }
  return { resolved, failed };
}

export function startPaymentReconciliationWorker(): void {
  if (handle) return;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const result = await reconcilePendingPayments();
      if (result.resolved > 0) {
        getLogger().info(
          { event: "payments_reconciled", count: result.resolved, failed: result.failed },
          "reconciled pending payments",
        );
      }
      if (result.failed > 0) {
        getLogger().error(
          { event: "payment_reconcile_partial_failure", resolved: result.resolved, failed: result.failed },
          "payment reconciliation completed with row failures",
        );
      }
      // A partial pass still made progress; record it so worker status reflects
      // forward movement. Only a top-level failure (e.g. DB query) skips this.
      recordWorkerPass("paymentReconciliation");
    } catch (err) {
      getLogger().error({ event: "payment_reconcile_failed", err }, "payment reconciliation failed");
    } finally {
      inFlight = false;
    }
  };
  handle = setInterval(() => void tick(), INTERVAL_MS);
  handle.unref?.();
  void tick();
}

export function stopPaymentReconciliationWorker(): void {
  if (handle) clearInterval(handle);
  handle = null;
}
