import { Router, type NextFunction, type Request, type Response, type Router as RouterType } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { getCachedProbes } from "../lib/probes.js";
import { overallReadinessStatus } from "../lib/readiness.js";
import { isAccepting } from "../lib/lifecycle.js";
import { pgClient } from "../db/client.js";
import { config } from "../config.js";
import { AppError } from "../lib/errors.js";
import { getWorkerStatus } from "../lib/workerStatus.js";

const router: RouterType = Router();
const SERVICE_NAME = "synapsvault";
const SERVICE_VERSION = "1.0.0";

interface TableRow {
  table_name: string;
}

interface CountRow {
  cnt: number;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isDebugRoutesEnabled(): boolean {
  const cfg = config as { ENABLE_DEBUG_ROUTES?: boolean | string };
  if (typeof cfg.ENABLE_DEBUG_ROUTES === "boolean") {
    return cfg.ENABLE_DEBUG_ROUTES;
  }
  if (typeof cfg.ENABLE_DEBUG_ROUTES === "string") {
    return cfg.ENABLE_DEBUG_ROUTES === "true";
  }
  return false;
}

/**
 * Shared guard for debug and operations routes:
 * 1. Returns 404 when debug/ops routes are not explicitly enabled.
 * 2. Enforces constant-time SHA-256 verification of `X-Admin-Key` against `config.ADMIN_API_KEY`.
 */
function requireOpsDebugAccess(req: Request, _res: Response, next: NextFunction): void {
  if (!isDebugRoutesEnabled()) {
    next(new AppError("NOT_FOUND", "Not found"));
    return;
  }

  const expected = config.ADMIN_API_KEY;
  const key = req.headers["x-admin-key"];
  if (!expected || typeof key !== "string" || !timingSafeEqual(digest(key), digest(expected))) {
    next(new AppError("UNAUTHORIZED", "Unauthorized"));
    return;
  }

  next();
}

function asyncRoute(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void fn(req, res, next).catch(next);
  };
}

// Liveness probe — is the service running?
router.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    network: config.NETWORK,
    timestamp: new Date().toISOString(),
  });
});

// Readiness probe — is the service ready to handle requests?
router.get(
  "/health/ready",
  asyncRoute(async (_req, res) => {
    if (!isAccepting()) {
      res.status(503).json({
        status: "shutting_down",
        service: SERVICE_NAME,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const checks = await getCachedProbes();
    const status = overallReadinessStatus(checks);
    const statusCode = status === "ok" ? 200 : 503;

    res.status(statusCode).json({
      status,
      service: SERVICE_NAME,
      checks,
      version: SERVICE_VERSION,
      network: config.NETWORK,
      timestamp: new Date().toISOString(),
    });
  }),
);

// Debug DB endpoint — only served when ENABLE_DEBUG_ROUTES is enabled AND the caller
// supplies the correct X-Admin-Key, so staging/preview deployments are safe.
router.get(
  "/debug/db",
  requireOpsDebugAccess,
  asyncRoute(async (_req, res) => {
    try {
      // Use raw postgres client to avoid drizzle abstraction.
      const [result, tables, pubRows, resRows] = await Promise.all([
        pgClient`SELECT current_database() as db, current_schema() as schema, version() as pg_version`,
        pgClient<TableRow[]>`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
        pgClient<CountRow[]>`SELECT count(*)::int as cnt FROM publishers`,
        pgClient<CountRow[]>`SELECT count(*)::int as cnt FROM resources`,
      ]);

      res.json({
        connection: result[0],
        tables: tables.map((t) => t.table_name),
        publishers: Number(pubRows[0]?.cnt ?? 0),
        resources: Number(resRows[0]?.cnt ?? 0),
      });
    } catch {
      throw new AppError("INTERNAL_ERROR", "Database debug query failed");
    }
  }),
);

// Operations endpoint — leader status and per-worker last-success timestamps.
// Protected by the same ADMIN_API_KEY + ENABLE_DEBUG_ROUTES gate as /debug/db
// so staging/preview deployments don't leak operational details publicly.
// Worker states are distinguishable without leaking credentials (#217):
//   isLeader=false          → this replica is a standby (never ran workers)
//   lastSuccessAt=null      → worker is registered but has not completed a pass
//   lastSuccessAt=<ts>      → worker completed at least one pass; stale ts = stalled
router.get("/ops/workers", requireOpsDebugAccess, (_req, res) => {
  const status = getWorkerStatus();
  res.json({
    ...status,
    timestamp: new Date().toISOString(),
  });
});

export default router;