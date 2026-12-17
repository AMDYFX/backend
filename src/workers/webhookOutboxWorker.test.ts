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

import {
  cleanupExpiredOutbox,
  replayWebhookDelivery,
  startWebhookOutboxWorker,
  stopWebhookOutboxWorker,
} from "./webhookOutboxWorker.js";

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


describe("webhookOutboxWorker failure isolation (#326)", () => {
  it("keeps cleanup running when delivery phase throws and reports distinct event", async () => {
    // Delivery select throws (processPending will call select().from()... so make select throw).
    m.select.mockImplementationOnce(() => { throw new Error("delivery db down"); });
    // cleanupExpiredOutbox select returns empty.
    emptyCleanupSelect();

    startWebhookOutboxWorker();
    await vi.advanceTimersByTimeAsync(0);

    // Cleanup still ran (second select) and worker pass was NOT recorded.
    expect(m.select).toHaveBeenCalledTimes(2);
    const { recordWorkerPass } = await import("../lib/workerStatus.js");
    expect(recordWorkerPass).not.toHaveBeenCalled();
  });

  it("keeps tick alive and reports cleanup failure distinctly when cleanup throws", async () => {
    // tick 1: delivery ok (no rows), cleanup throws
    batchSelect([]);
    m.select.mockImplementationOnce(() => { throw new Error("cleanup db down"); });
    // tick 2: both succeed
    batchSelect([]);
    emptyCleanupSelect();

    startWebhookOutboxWorker();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);

    const { recordWorkerPass } = await import("../lib/workerStatus.js");
    // first tick had cleanup failure -> no pass; second tick clean -> pass recorded
    expect(recordWorkerPass).toHaveBeenCalledTimes(1);
    expect(recordWorkerPass).toHaveBeenCalledWith("webhookOutbox");
  });
});

describe("webhookOutboxWorker delivery identity (#324)", () => {
  it("persists generated deliveryId before first outbound request and reuses it", async () => {
    const row = makeRow({ id: "row-1", deliveryId: null });
    batchSelect([row]);
    emptyCleanupSelect();

    const events: string[] = [];
    m.where.mockImplementation(async () => { events.push("where"); return undefined; });
    m.set.mockImplementation((payload: any) => {
      if (payload && Object.prototype.hasOwnProperty.call(payload, "deliveryId") && Object.keys(payload).length === 1) {
        events.push("persist-delivery-id");
        // simulate returning() chain
        return { where: () => ({ returning: async () => [{ deliveryId: payload.deliveryId }] }) };
      }
      events.push("update:" + (payload?.status ?? "other"));
      return { where: m.where };
    });
    m.update.mockReturnValue({ set: m.set });
    m.deliver.mockImplementation(async (_t: any, _p: any, opts: any) => {
      events.push("deliver:" + opts.deliveryId);
      return { delivered: true };
    });

    startWebhookOutboxWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(events[0]).toBe("persist-delivery-id");
    expect(events[1]).toMatch(/^deliver:/);
    const deliveredId = events[1].split(":")[1];
    expect(deliveredId).toMatch(/^wh_/);
    // delivered status update should use same id
    const deliveredUpdate = m.set.mock.calls.find((c: any[]) => c[0]?.status === "delivered");
    expect(deliveredUpdate?.[0].deliveryId).toBe(deliveredId);
  });

  it("does not send when deliveryId persistence fails", async () => {
    const row = makeRow({ id: "row-2", deliveryId: null });
    batchSelect([row]);
    emptyCleanupSelect();

    m.set.mockImplementation((payload: any) => {
      if (payload && Object.prototype.hasOwnProperty.call(payload, "deliveryId") && Object.keys(payload).length === 1) {
        return { where: () => ({ returning: async () => { throw new Error("db write failed"); } }) };
      }
      return { where: m.where };
    });
    m.update.mockReturnValue({ set: m.set });

    startWebhookOutboxWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(m.deliver).not.toHaveBeenCalled();
  });
});

describe("webhook outbox retention/failedAt (#322)", () => {
  it("cleanupExpiredOutbox uses failedAt for failed rows (fallback createdAt) and deliveredAt for delivered", async () => {
    // capture where arg shape by making select return rows to delete
    const whereArgs: unknown[] = [];
    const chain = {
      from: () => chain,
      where: (arg: unknown) => { whereArgs.push(arg); return chain; },
      limit: () => Promise.resolve([{ id: "x" }]),
    };
    m.select.mockReturnValueOnce(chain);
    const delWhere = vi.fn().mockResolvedValue(undefined);
    m.delete.mockReturnValue({ where: delWhere });

    const deleted = await cleanupExpiredOutbox({ retentionDays: 7, batchSize: 10 });
    expect(deleted).toBe(1);
    expect(m.delete).toHaveBeenCalledTimes(1);
    expect(delWhere).toHaveBeenCalledTimes(1);
    expect(whereArgs).toHaveLength(1);
    // sanity: query was built (shape checked indirectly by SQL chunk inspection)
    const arg = whereArgs[0] as { queryChunks?: Array<{ value?: unknown; name?: string }> };
    const names = (arg.queryChunks ?? [])
      .map((c: any) => (c && typeof c === "object" && "name" in c ? String(c.name) : ""))
      .join(" ");
    expect(names).toContain("failed_at");
    expect(names).toContain("delivered_at");
    expect(names).toContain("created_at");
  });

  it("replay resets failedAt/deliveredAt and schedules immediate retry", async () => {
    // select existing failed row
    const row = makeRow({ id: "row-r", status: "failed" as any });
    (row as any).failedAt = new Date("2025-01-01T00:00:00Z");
    (row as any).deliveredAt = null;
    const selectChain = {
      from: () => selectChain,
      where: () => selectChain,
      limit: () => Promise.resolve([row]),
    };
    m.select.mockReturnValueOnce(selectChain);

    const returning = vi.fn().mockResolvedValue([{ ...row, status: "pending", failedAt: null, attempts: 0 }]);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    m.update.mockReturnValueOnce({ set });

    const updated = await replayWebhookDelivery("row-r", "pub-1");

    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      status: "pending",
      attempts: 0,
      lastError: null,
      deliveredAt: null,
      failedAt: null,
    }));
    expect(updated.status).toBe("pending");
  });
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
