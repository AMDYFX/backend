/**
 * SynapsVault — Admin Routes
 * Protected by X-Admin-Key header. Never expose to the public internet
 * without an additional layer (VPN / IP whitelist recommended).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { db } from "../db/client.js";
import { resources, publishers, payments, moderationEvents } from "../db/schema.js";
import { desc, asc, count, and, or, eq, ne, gte, lte, inArray, sql, type SQL } from "drizzle-orm";
import { getLogger } from "../lib/logger.js";
import { AppError } from "../lib/errors.js";
import {
  adminDelistResource,
  adminRestoreResource,
  listVerificationReviewQueue,
  resolveVerificationReview,
} from "../services/resourceService.js";
import { config } from "../config.js";

const router = Router();

const MAX_PAGE_LIMIT = 200;
const DEFAULT_PAGE_LIMIT = 50;
/** Upper bound on minAgeMinutes (1 year) so the cutoff cannot overflow. */
const MAX_AGE_MINUTES = 525_600;
const SETTLEMENT_STATES = ["pending", "settled", "failed"] as const;
const DELIVERY_STATES = ["delivered", "undelivered"] as const;

type SettlementState = (typeof SETTLEMENT_STATES)[number];
type DeliveryState = (typeof DELIVERY_STATES)[number];

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function adminActor(req: Request): string {
  const rawKey = req.headers["x-admin-key"];
  if (typeof rawKey !== "string") {
    throw new AppError("UNAUTHORIZED", "Unauthorized");
  }
  return `admin:${createHash("sha256").update(rawKey).digest("hex").slice(0, 12)}`;
}

/** Constant-time check of X-Admin-Key against ADMIN_API_KEY (disabled when unset). */
function adminAuth(req: Request, _res: Response, next: NextFunction) {
  const expected = config.ADMIN_API_KEY;
  const key = req.headers["x-admin-key"];
  if (!expected || typeof key !== "string" || !timingSafeEqual(digest(key), digest(expected))) {
    throw new AppError("UNAUTHORIZED", "Unauthorized");
  }
  next();
}

/** Wraps async Express handlers so rejected promises always reach the error middleware. */
function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res, next).catch(next);
  };
}

// ── Query & body validation helpers (#226) ─────────────────────────────────
//
// Admin endpoints use a strict, explicit query policy:
//   * Repeated parameters (arrays) and nested objects are ALWAYS rejected
//     with VALIDATION_ERROR — there is no "first value wins" behaviour.
//   * Unknown keys are rejected with VALIDATION_ERROR so typos surface
//     immediately instead of being silently ignored.
//   * Empty-string values are treated as "absent" for optional filters.

function assertScalarQuery(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid ${name}: repeated parameters are not supported; provide a single value`,
    );
  }
  if (typeof value !== "string") {
    throw new AppError("VALIDATION_ERROR", `Invalid ${name}: expected a single string value`);
  }
  return value;
}

function assertQueryKeys(query: Request["query"], allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(query)) {
    if (!allowedSet.has(key)) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Unknown query parameter '${key}'; allowed: ${allowed.join(", ")}`,
      );
    }
  }
}

function optionalStringQuery(query: Request["query"], name: string): string | undefined {
  const raw = assertScalarQuery(query[name], name);
  if (raw === undefined || raw === "") return undefined;
  return raw;
}

function parseDateParam(value: unknown, name: string): Date | undefined {
  const raw = assertScalarQuery(value, name);
  if (raw === undefined || raw === "") return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError("VALIDATION_ERROR", `Invalid ${name} date`);
  }
  return parsed;
}

function parseDateRange(fromRaw: unknown, toRaw: unknown): { from?: Date; to?: Date } {
  const from = parseDateParam(fromRaw, "from");
  const to = parseDateParam(toRaw, "to");
  if (from !== undefined && to !== undefined && from.getTime() > to.getTime()) {
    throw new AppError("VALIDATION_ERROR", "Invalid date range: 'from' must not be after 'to'");
  }
  return { from, to };
}

function parsePositiveIntParam(value: unknown, name: string, max: number, fallback: number): number {
  const raw = assertScalarQuery(value, name);
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new AppError("VALIDATION_ERROR", `Invalid ${name}: expected an integer 1-${max}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new AppError("VALIDATION_ERROR", `Invalid ${name}: expected an integer 1-${max}`);
  }
  return Math.max(1, Math.min(parsed, max));
}

function parseNonNegativeIntParam(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = assertScalarQuery(value, name);
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new AppError("VALIDATION_ERROR", `Invalid ${name}: expected a non-negative integer`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new AppError("VALIDATION_ERROR", `Invalid ${name}: expected an integer 0-${max}`);
  }
  return parsed;
}

function requireNonEmptyReason(body: unknown): string {
  if (typeof body !== "object" || body === null) {
    throw new AppError("VALIDATION_ERROR", "reason is required");
  }
  const reason = (body as { reason?: unknown }).reason;
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new AppError("VALIDATION_ERROR", "reason is required");
  }
  return reason.trim();
}

function parseEnumList<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T[] | undefined {
  const raw = assertScalarQuery(value, name);
  if (raw === undefined || raw === "") return undefined;
  const items = [...new Set(raw.split(",").map((v) => v.trim()).filter(Boolean))];
  const allowedList = allowed as readonly string[];
  const bad = items.filter((v) => !allowedList.includes(v));
  if (items.length === 0 || bad.length > 0) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid ${name}: expected one or more of ${allowed.join(", ")}`,
    );
  }
  return items as T[];
}

function parseMinAgeMinutes(value: unknown): number {
  return parseNonNegativeIntParam(value, "minAgeMinutes", MAX_AGE_MINUTES) ?? 0;
}

// ── Routes ─────────────────────────────────────────────────────────────────

/** GET /admin/stats */
router.get(
  "/admin/stats",
  adminAuth,
  asyncHandler(async (_req, res) => {
    const [[totalResources], [totalPublishers], [totalPayments]] = await Promise.all([
      db.select({ count: count() }).from(resources),
      db.select({ count: count() }).from(publishers),
      db.select({ count: count() }).from(payments),
    ]);

    res.json({
      resources: Number(totalResources?.count ?? 0),
      publishers: Number(totalPublishers?.count ?? 0),
      payments: Number(totalPayments?.count ?? 0),
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  }),
);

/** POST /admin/delist/:id */
router.post(
  "/admin/delist/:id",
  adminAuth,
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    const rawReason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    const reason = rawReason.length > 0 ? rawReason : undefined;
    const actor = adminActor(req);

    const resource = await adminDelistResource(id, { reason, actor });
    if (!resource) {
      throw new AppError("NOT_FOUND", "Resource not found");
    }

    getLogger().warn(
      { resourceId: id, event: "admin_delist", actor, reason },
      "resource delisted by admin",
    );
    res.json({ success: true, id, delistedAt: new Date().toISOString() });
  }),
);

/**
 * POST /admin/restore/:id — body { reason } (#229)
 *
 * Explicit reversal of a mistaken administrative delist. Requires a
 * non-empty `reason`; the service records an immutable moderation event and
 * re-checks verification / chain-state eligibility before clearing the
 * delist flag. Prior moderation history is preserved.
 */
router.post(
  "/admin/restore/:id",
  adminAuth,
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    const reason = requireNonEmptyReason(req.body);
    const actor = adminActor(req);

    const result = await adminRestoreResource(id, { reason, actor });
    if (!result.ok) {
      if (result.error === "not_found") throw new AppError("NOT_FOUND", "Resource not found");
      if (result.error === "not_delisted") {
        throw new AppError("CONFLICT", "Resource is not administratively delisted");
      }
      if (result.error === "verification_ineligible" || result.error === "chain_state_ineligible") {
        throw new AppError(
          "FORBIDDEN",
          "Resource is not eligible for restoration (verification or chain state does not permit relisting)",
        );
      }
      throw new AppError("CONFLICT", "Resource could not be restored");
    }

    getLogger().warn(
      { resourceId: id, event: "admin_restore", actor, reason },
      "resource restored by admin",
    );
    res.json({ success: true, id, status: "restored" });
  }),
);

/** GET /admin/verification-reviews — queue of low-confidence holds (#188) */
router.get(
  "/admin/verification-reviews",
  adminAuth,
  asyncHandler(async (req, res) => {
    assertQueryKeys(req.query, ["limit", "page"]);
    const limit = parsePositiveIntParam(req.query.limit, "limit", MAX_PAGE_LIMIT, DEFAULT_PAGE_LIMIT);
    const page = parsePositiveIntParam(req.query.page, "page", Number.MAX_SAFE_INTEGER, 1);
    const entries = await listVerificationReviewQueue(limit, (page - 1) * limit);
    res.json({ page, limit, entries });
  }),
);

/** POST /admin/verification-reviews/:id/resolve — body { decision, reason } (#188) */
router.post(
  "/admin/verification-reviews/:id/resolve",
  adminAuth,
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    const decision = req.body?.decision;
    if (decision !== "approve" && decision !== "reject") {
      throw new AppError("VALIDATION_ERROR", "decision must be 'approve' or 'reject'");
    }
    const reason = requireNonEmptyReason(req.body);
    const actor = adminActor(req);

    const result = await resolveVerificationReview(id, { decision, reason, actor });
    if (!result.ok) {
      if (result.error === "not_found") throw new AppError("NOT_FOUND", "Resource not found");
      if (result.error === "delisted") {
        throw new AppError(
          "FORBIDDEN",
          "Resource was delisted by an administrator and cannot be relisted",
        );
      }
      throw new AppError("CONFLICT", "Resource is not awaiting verification review");
    }

    getLogger().info(
      { resourceId: id, event: "verification_review_resolved", actor, decision, reason },
      "verification review resolved",
    );
    res.json({ success: true, id, status: result.status });
  }),
);

/**
 * GET /admin/audit
 *
 * Query params (unknown keys rejected):
 *   resourceId — exact resource id filter
 *   payer      — exact payer address filter
 *   from / to  — inclusive ISO-8601 bounds on paidAt
 *   limit      — 1-200 (default 50)
 *   page       — >= 1 (default 1)
 */
router.get(
  "/admin/audit",
  adminAuth,
  asyncHandler(async (req, res) => {
    assertQueryKeys(req.query, ["limit", "page", "resourceId", "payer", "from", "to"]);
    const limit = parsePositiveIntParam(req.query.limit, "limit", MAX_PAGE_LIMIT, DEFAULT_PAGE_LIMIT);
    const page = parsePositiveIntParam(req.query.page, "page", Number.MAX_SAFE_INTEGER, 1);
    const offset = (page - 1) * limit;

    const resourceId = optionalStringQuery(req.query, "resourceId");
    const payer = optionalStringQuery(req.query, "payer");
    const { from, to } = parseDateRange(req.query.from, req.query.to);

    const conditions: SQL[] = [];
    if (resourceId !== undefined) conditions.push(eq(payments.resourceId, resourceId));
    if (payer !== undefined) conditions.push(eq(payments.payerAddress, payer));
    if (from !== undefined) conditions.push(gte(payments.paidAt, from));
    if (to !== undefined) conditions.push(lte(payments.paidAt, to));

    const rows = await db
      .select({
        id: payments.id,
        resourceId: payments.resourceId,
        payer: payments.payerAddress,
        amount: payments.amount,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(payments.paidAt), desc(payments.id))
      .limit(limit)
      .offset(offset);

    res.json({ page, limit, entries: rows });
  }),
);

/**
 * GET /admin/moderation-events & GET /admin/moderation-history
 *
 * Paginated, read-only moderation history for a resource. Requires the
 * `X-Admin-Key` header (same constant-time check as every /admin route);
 * requests without a valid key are rejected with 401 UNAUTHORIZED.
 */
router.get(
  ["/admin/moderation-events", "/admin/moderation-history"],
  adminAuth,
  asyncHandler(async (req, res) => {
    assertQueryKeys(req.query, ["limit", "page", "offset", "resourceId", "actor", "from", "to"]);
    const limit = parsePositiveIntParam(req.query.limit, "limit", MAX_PAGE_LIMIT, DEFAULT_PAGE_LIMIT);
    const page = parsePositiveIntParam(req.query.page, "page", Number.MAX_SAFE_INTEGER, 1);
    const rawOffset = parseNonNegativeIntParam(req.query.offset, "offset");
    const offset = rawOffset !== undefined ? rawOffset : (page - 1) * limit;

    const resourceId = optionalStringQuery(req.query, "resourceId");
    const actor = optionalStringQuery(req.query, "actor");
    const { from, to } = parseDateRange(req.query.from, req.query.to);

    const conditions: SQL[] = [];
    if (resourceId !== undefined) conditions.push(eq(moderationEvents.resourceId, resourceId));
    if (actor !== undefined) conditions.push(eq(moderationEvents.actor, actor));
    if (from !== undefined) conditions.push(gte(moderationEvents.createdAt, from));
    if (to !== undefined) conditions.push(lte(moderationEvents.createdAt, to));
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const isHistoryRoute = req.path === "/admin/moderation-history";
    const [entries, totalRows] = await Promise.all([
      db
        .select({
          id: moderationEvents.id,
          resourceId: moderationEvents.resourceId,
          actor: moderationEvents.actor,
          action: moderationEvents.action,
          reason: moderationEvents.reason,
          metadata: moderationEvents.metadata,
          createdAt: moderationEvents.createdAt,
        })
        .from(moderationEvents)
        .where(where)
        .orderBy(desc(moderationEvents.createdAt), desc(moderationEvents.id))
        .limit(isHistoryRoute ? limit + 1 : limit)
        .offset(offset),
      isHistoryRoute
        ? Promise.resolve([])
        : db.select({ count: count() }).from(moderationEvents).where(where),
    ]);

    const responseBody: Record<string, unknown> = {
      page,
      limit,
      offset,
      entries: entries.slice(0, limit),
    };

    if (isHistoryRoute) {
      responseBody.filters = { resourceId, actor, from, to };
      responseBody.hasMore = entries.length > limit;
    } else {
      responseBody.total = Number(totalRows[0]?.count ?? 0);
    }

    res.json(responseBody);
  }),
);

// ── Payment exceptions (settlement / delivery reconciliation) ───────────────

function buildPaymentExceptionWhere(
  cutoff: Date,
  settlement: SettlementState[] | undefined,
  delivery: DeliveryState[] | undefined,
): SQL | undefined {
  const conditions: SQL[] = [lte(payments.paidAt, cutoff)];
  if (settlement) conditions.push(inArray(payments.status, settlement));
  if (delivery) conditions.push(inArray(payments.deliveryStatus, delivery));
  if (!settlement && !delivery) {
    conditions.push(or(ne(payments.status, "settled"), eq(payments.deliveryStatus, "undelivered"))!);
  }
  return and(...conditions);
}

/**
 * GET /admin/payments/exceptions
 *
 * Reconciliation view of payments that need recovery. Query params
 * (unknown keys rejected):
 *   settlement     — comma list of pending|settled|failed
 *   delivery       — comma list of delivered|undelivered
 *   minAgeMinutes  — only rows paid at least this long ago (default 0)
 *   limit          — 1-200 (default 50); oldest first so the most overdue
 *                    rows are always inside the bound
 */
router.get(
  "/admin/payments/exceptions",
  adminAuth,
  asyncHandler(async (req, res) => {
    assertQueryKeys(req.query, ["settlement", "delivery", "minAgeMinutes", "limit"]);
    const settlement = parseEnumList(req.query.settlement, SETTLEMENT_STATES, "settlement");
    const delivery = parseEnumList(req.query.delivery, DELIVERY_STATES, "delivery");
    const minAgeMinutes = parseMinAgeMinutes(req.query.minAgeMinutes);
    const limit = parsePositiveIntParam(req.query.limit, "limit", MAX_PAGE_LIMIT, DEFAULT_PAGE_LIMIT);

    const now = new Date();
    const cutoff = new Date(now.getTime() - minAgeMinutes * 60_000);
    const where = buildPaymentExceptionWhere(cutoff, settlement, delivery);

    const [entries, [summaryRow]] = await Promise.all([
      db
        .select({
          id: payments.id,
          resourceId: payments.resourceId,
          payer: payments.payerAddress,
          recipient: payments.recipientAddress,
          amount: payments.amount,
          status: payments.status,
          deliveryStatus: payments.deliveryStatus,
          paidAt: payments.paidAt,
        })
        .from(payments)
        .where(where)
        .orderBy(asc(payments.paidAt), asc(payments.id))
        .limit(limit),
      db
        .select({
          total: sql<number>`count(*)::int`,
          pending: sql<number>`count(*) filter (where ${payments.status} = 'pending')::int`,
          settled: sql<number>`count(*) filter (where ${payments.status} = 'settled')::int`,
          failed: sql<number>`count(*) filter (where ${payments.status} = 'failed')::int`,
          delivered: sql<number>`count(*) filter (where ${payments.deliveryStatus} = 'delivered')::int`,
          undelivered: sql<number>`count(*) filter (where ${payments.deliveryStatus} = 'undelivered')::int`,
          under1h: sql<number>`count(*) filter (where ${payments.paidAt} > now() - interval '1 hour')::int`,
          from1hTo24h: sql<number>`count(*) filter (where ${payments.paidAt} <= now() - interval '1 hour' and ${payments.paidAt} > now() - interval '24 hours')::int`,
          from1dTo7d: sql<number>`count(*) filter (where ${payments.paidAt} <= now() - interval '24 hours' and ${payments.paidAt} > now() - interval '7 days')::int`,
          over7d: sql<number>`count(*) filter (where ${payments.paidAt} <= now() - interval '7 days')::int`,
          oldestPaidAt: sql<Date | string | null>`min(${payments.paidAt})`,
        })
        .from(payments)
        .where(where),
    ]);

    const s = summaryRow ?? {
      total: 0,
      pending: 0,
      settled: 0,
      failed: 0,
      delivered: 0,
      undelivered: 0,
      under1h: 0,
      from1hTo24h: 0,
      from1dTo7d: 0,
      over7d: 0,
      oldestPaidAt: null,
    };
    const oldest = s.oldestPaidAt ? new Date(s.oldestPaidAt) : null;
    const total = Number(s.total);

    res.json({
      filters: {
        settlement: settlement ?? null,
        delivery: delivery ?? null,
        minAgeMinutes,
        defaultExceptionSet: !settlement && !delivery,
      },
      limit,
      truncated: total > entries.length,
      entries: entries.map((e) => ({
        ...e,
        ageSeconds: Math.max(0, Math.floor((now.getTime() - new Date(e.paidAt).getTime()) / 1000)),
      })),
      summary: {
        total,
        bySettlement: {
          pending: Number(s.pending),
          settled: Number(s.settled),
          failed: Number(s.failed),
        },
        byDelivery: {
          delivered: Number(s.delivered),
          undelivered: Number(s.undelivered),
        },
        byAge: {
          under1h: Number(s.under1h),
          from1hTo24h: Number(s.from1hTo24h),
          from1dTo7d: Number(s.from1dTo7d),
          over7d: Number(s.over7d),
        },
        oldestPaidAt: oldest ? oldest.toISOString() : null,
        oldestAgeSeconds: oldest
          ? Math.max(0, Math.floor((now.getTime() - oldest.getTime()) / 1000))
          : null,
      },
      generatedAt: now.toISOString(),
    });
  }),
);

export default router;