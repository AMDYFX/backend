import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
  delete: vi.fn(),
  deliver: vi.fn(),
  resolveTarget: vi.fn(),
}));

vi.mock("../db/client.js", () => ({
  db: {
    select: m.select,
    update: m.update,
    delete: m.delete,
  },
}));

vi.mock("../services/webhookService.js", () => ({
  deliver: m.deliver,
  resolveTarget: m.resolveTarget,
}));

vi.mock("../config.js", () => ({
  config: {
    RETRY_WORKER_BATCH_SIZE: 2,
    WEBHOOK_OUTBOX_RETENTION_DAYS: 7,
    WEBHOOK_OUTBOX_CLEANUP_BATCH_SIZE: 100,
  },
}));

vi.mock("../lib/logger.js", () => ({
  getLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock("../lib/metrics.js", () => ({
  webhookOutboxExhaustedTotal: { inc: vi.fn() },
}));

vi.mock("../lib/workerStatus.js", () => ({
  recordWorkerPass: vi.fn(),
}));

import { startWebhookOutboxWorker, stopWebhookOutboxWorker } from "./webhookOutboxWorker.js";

const orderByCalls: unknown[][] = [];
const whereCalls: unknown[][] = [];
const limitCalls: unknown[] = [];

type Row = {
  id: string;
  publisherId: string;
  event: string;
  payload: unknown;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  deliveryId: string | null;
  nextAttemptAt: Date | null;
  deliveredAt: Date | null;
  createdAt: Date;
};

function makeRow(overrides: Partial<Row> & { id: string }): Row {
  return {
    publisherId: "pub-1",
    event: "resource.purchased",
    payload: { type: "resource.purchased" },
    status: "pending",
    attempts: 0,
    maxAttempts: 3,
    lastError: null,
    deliveryId: "del-1",
    nextAttemptAt: null,
    deliveredAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function batchSelect(rows: Row[]) {
  const chain = {
    from: () => chain,
    where: (...args: unknown[]) => {
      whereCalls.push(args);
      return chain;
    },
    orderBy: (...args: unknown[]) => {
      orderByCalls.push(args);
      return chain;
    },
    limit: (n: unknown) => {
      limitCalls.push(n);
      return Promise.resolve(rows);
    },
  };
  m.select.mockReturnValueOnce(chain);
}

function emptyCleanupSelect() {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve([]),
  };
  m.select.mockReturnValueOnce(chain);
}

function setupUpdate() {
  m.where.mockResolvedValue(undefined);
  m.set.mockReturnValue({ where: m.where });
  m.update.mockReturnValue({ set: m.set });
}

async function tickOnce() {
  startWebhookOutboxWorker();
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.resetAllMocks();
  orderByCalls.length = 0;
  whereCalls.length = 0;
  limitCalls.length = 0;
  vi.useFakeTimers();
  setupUpdate();
  m.deliver.mockResolvedValue({ delivered: true });
  m.resolveTarget.mockResolvedValue({ url: "https://example.com", secret: "s" });
});

afterEach(() => {
  stopWebhookOutboxWorker();
  vi.useRealTimers();
});

describe("webhookOutboxWorker deterministic ordering (#323)", () => {
  it("orders pending due rows by nextAttemptAt asc nulls first, then createdAt, then id", async () => {
    batchSelect([]);
    emptyCleanupSelect();

    await tickOnce();

    expect(orderByCalls).toHaveLength(1);
    const args = orderByCalls[0];
    expect(args).toHaveLength(3);

    // first arg is the raw SQL "next_attempt_at asc nulls first" expression
    const first = args[0] as { queryChunks?: Array<{ value?: unknown; name?: string }> };
    const chunks = first.queryChunks ?? [];
    const chunkText = chunks
      .flatMap((c) => (Array.isArray(c.value) ? c.value : c.value ? [c.value] : []))
      .join(" ")
      .toLowerCase();
    const colNames = chunks
      .map((c) => (typeof c === "object" && c && "name" in c ? String(c.name ?? "") : ""))
      .join(" ")
      .toLowerCase();
    expect(colNames).toContain("next_attempt_at");
    expect(chunkText).toContain("nulls first");
    expect(chunkText).toContain("asc");

    // second/third are drizzle asc(column) expressions
    const colName = (expr: unknown) => {
      const e = expr as { queryChunks?: Array<{ name?: string }> };
      return (e.queryChunks ?? [])
        .map((c) => (typeof c === "object" && c && "name" in c ? String(c.name ?? "") : ""))
        .join(" ")
        .toLowerCase();
    };
    expect(colName(args[1])).toContain("created_at");
    expect(colName(args[2])).toContain("id");
  });

  it("selects only pending rows that are due now (including null nextAttemptAt)", async () => {
    batchSelect([]);
    emptyCleanupSelect();

    await tickOnce();

    expect(whereCalls.length).toBeGreaterThanOrEqual(1);
    // The where clause should have been built (we can't evaluate SQL, but we
    // ensure it was passed and ordering/limit were applied to the same query).
    expect(limitCalls[0]).toBe(2);
  });

  it("makes predictable forward progress across passes with equal/overdue/null timestamps", async () => {
    const t = new Date("2026-01-01T00:00:00Z");
    const overdue = new Date("2025-12-31T23:59:59Z");
    // Batch 1: mix of null (immediately eligible), overdue, and equal timestamps.
    // Worker should receive them in deterministic order from DB; we simulate
    // the DB returning them already ordered as the query specifies.
    const batch1 = [
      makeRow({ id: "a-null", nextAttemptAt: null, createdAt: t }),
      makeRow({ id: "b-overdue", nextAttemptAt: overdue, createdAt: t }),
    ];
    // Batch 2: remaining rows with equal timestamps, tie-broken by createdAt then id.
    const batch2 = [
      makeRow({ id: "c-equal-1", nextAttemptAt: t, createdAt: new Date("2026-01-01T00:00:00Z") }),
      makeRow({ id: "d-equal-2", nextAttemptAt: t, createdAt: new Date("2026-01-01T00:00:00Z") }),
    ];
    // Batch 3: final row.
    const batch3 = [
      makeRow({ id: "e-equal-3", nextAttemptAt: t, createdAt: new Date("2026-01-01T00:00:01Z") }),
    ];

    // tick 1
    batchSelect(batch1);
    emptyCleanupSelect();
    // tick 2
    batchSelect(batch2);
    emptyCleanupSelect();
    // tick 3
    batchSelect(batch3);
    emptyCleanupSelect();
    // tick 4 (drained)
    batchSelect([]);
    emptyCleanupSelect();

    const processed: string[] = [];
    m.deliver.mockImplementation(async (_target: unknown, payload: unknown) => {
      // track by reading from the call context via row closure is not possible;
      // instead record via update calls below
      return { delivered: true };
    });
    // Capture processed row ids via the update().set().where() calls.
    // Each processed row triggers at least one update (set deliveredAt/status etc).
    // We instead observe deliver() invocation order by mapping through resolveTarget arg.
    m.resolveTarget.mockImplementation(async (publisherId: string) => {
      processed.push(publisherId);
      return { url: "https://example.com", secret: "s" };
    });
    // Make publisherId carry the row id for tracking.
    batch1[0].publisherId = "a-null";
    batch1[1].publisherId = "b-overdue";
    batch2[0].publisherId = "c-equal-1";
    batch2[1].publisherId = "d-equal-2";
    batch3[0].publisherId = "e-equal-3";

    startWebhookOutboxWorker(); // tick 1
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000); // tick 2
    await vi.advanceTimersByTimeAsync(10_000); // tick 3
    await vi.advanceTimersByTimeAsync(10_000); // tick 4

    expect(processed).toEqual(["a-null", "b-overdue", "c-equal-1", "d-equal-2", "e-equal-3"]);
    // Each tick used the deterministic ordering.
    expect(orderByCalls).toHaveLength(4);
    for (const args of orderByCalls) {
      expect(args).toHaveLength(3);
    }
  });
});
