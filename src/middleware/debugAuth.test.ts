import { describe, it, expect } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { AppError } from "../lib/errors.js";
import { requireDebugAuth, type DebugAuthOptions } from "./debugAuth.js";

function createDebugTestApp(options: DebugAuthOptions) {
  const app = express();
  const guard = requireDebugAuth(options);

  app.get("/health/debug/state", guard, (_req, res) => {
    res.status(200).json({ endpoint: "state", status: "ok" });
  });

  app.get("/health/debug/probes", guard, (_req, res) => {
    res.status(200).json({ endpoint: "probes", status: "ok" });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      const status =
        err.code === "NOT_FOUND" ? 404 : err.code === "UNAUTHORIZED" ? 401 : 500;
      res.status(status).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: "Internal Server Error" });
  });

  return app;
}

describe("requireDebugAuth (#353)", () => {
  const routes = ["/health/debug/state", "/health/debug/probes"] as const;

  it.each(routes)("rejects %s when debug endpoints are disabled", async (route) => {
    const app = createDebugTestApp({ enabled: false, expectedKey: "debug-secret" });
    const res = await request(app).get(route).set("x-debug-key", "debug-secret");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
  });

  it.each(routes)("rejects %s when key configuration is missing", async (route) => {
    const app = createDebugTestApp({ enabled: true, expectedKey: undefined });
    const res = await request(app).get(route).set("x-debug-key", "any-key");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
  });

  it.each(routes)("rejects %s when key header is missing or mismatched", async (route) => {
    const app = createDebugTestApp({ enabled: true, expectedKey: "debug-secret" });

    const missingRes = await request(app).get(route);
    expect(missingRes.status).toBe(401);
    expect(missingRes.body).toEqual({ error: "Unauthorized" });

    const wrongRes = await request(app).get(route).set("x-debug-key", "wrong-secret");
    expect(wrongRes.status).toBe(401);
    expect(wrongRes.body).toEqual({ error: "Unauthorized" });
  });

  it.each(routes)("allows %s when enabled and key matches", async (route) => {
    const app = createDebugTestApp({ enabled: true, expectedKey: "debug-secret" });
    const res = await request(app).get(route).set("x-debug-key", "debug-secret");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "ok" });
  });
});