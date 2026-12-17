import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  select: vi.fn(),
  from: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  applySettlement: vi.fn(),
  recordWorkerPass: vi.fn(),
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock("../db/client.js", () => ({
  db: { select: m.select },
}));

vi.mock("../lib/paymentSettlement.js", () => ({
  applySettlement: m.applySettlement,
}));

vi.mock("../lib/logger.js", () => ({
  getLogger: () => m.logger,
}));

vi.mock("../lib/workerStatus.js", () => ({
  recordWorkerPass: m.recordWorkerPass,
}));

import {
  reconcilePendingPayments,
  startPaymentReconciliationWorker,
  stopPaymentReconciliationWorker,
} from "./paymentReconciliationWorker.js";

type Row = {
  id: string;
  status: string;
  paidAt: Date;
  settlementTxHash: string | null;
  settlementNetwork: string | null;
};

function makeRow(overrides: Partial<Row> & { id: string }): Row {
  return {
    status: "pending",
    paidAt: new Date("2026-01-01T00:00:00Z"),
    settlementTxHash: "tx-hash",
    settlementNetwork: "stellar",
    ...overrides,
  };
}

function mockSelect(rows: Row[]) {
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => Promise.resolve(rows),
  };
  m.select.mockReturnValue(chain);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  stopPaymentReconciliationWorker();
  vi.useRealTimers();
});

describe("reconcilePendingPayments (#328)", () => {
  it("isolates a settlement error so later rows still resolve and reports partial completion", async () => {
    const now = Date.now();
    mockSelect([
      makeRow({ id: "pay_1", settlementTxHash: "tx-1" }),
      makeRow({ id: "pay_2", settlementTxHash: "tx-2" }),
    ]);

    m.applySettlement
      .mockRejectedValueOnce(new Error("rpc timeout"))
      .mockResolvedValueOnce({ id: "pay_2", status: "settled" });

    const result = await reconcilePendingPayments(now);

    expect(result).toEqual({ resolved: 1, failed: 1 });
    expect(m.applySettlement).toHaveBeenCalledTimes(2);
    expect(m.applySettlement).toHaveBeenNthCalledWith(1, "pay_1", {
      status: "settled",
      txHash: "tx-1",
      network: "stellar",
      failureReason: null,
    });
    expect(m.applySettlement).toHaveBeenNthCalledWith(2, "pay_2", {
      status: "settled",
      txHash: "tx-2",
      network: "stellar",
      failureReason: null,
    });
    // The failed row remains eligible for retry on the next pass because it was
    // never transitioned out of pending (applySettlement threw before writing).
    expect(m.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "payment_reconcile_row_failed", paymentId: "pay_1" }),
      "payment reconciliation failed for row",
    );
  });

  it("records worker pass on partial completion but not on top-level query failure", async () => {
    // Partial completion: first throws, second succeeds -> pass recorded.
    mockSelect([
      makeRow({ id: "pay_1", settlementTxHash: "tx-1" }),
      makeRow({ id: "pay_2", settlementTxHash: "tx-2" }),
    ]);
    m.applySettlement
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ id: "pay_2", status: "settled" });

    startPaymentReconciliationWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(m.recordWorkerPass).toHaveBeenCalledWith("paymentReconciliation");
    expect(m.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "payment_reconcile_partial_failure", resolved: 1, failed: 1 }),
      "payment reconciliation completed with row failures",
    );

    // Top-level failure: select throws -> no pass recorded.
    stopPaymentReconciliationWorker();
    vi.resetAllMocks();
    vi.useFakeTimers();
    m.select.mockImplementation(() => {
      throw new Error("db unavailable");
    });

    startPaymentReconciliationWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(m.recordWorkerPass).not.toHaveBeenCalled();
    expect(m.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "payment_reconcile_failed" }),
      "payment reconciliation failed",
    );
  });
});
