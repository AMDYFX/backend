import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { config } from "../config.js";
import { AppError } from "../lib/errors.js";

export interface DebugAuthOptions {
  /** Whether the debug endpoints are enabled in the current environment/config. */
  enabled?: boolean;
  /** Expected debug access key; when unset or empty, debug auth fails closed. */
  expectedKey?: string;
  /** Header carrying the candidate debug key (defaults to `x-debug-key`). */
  headerName?: string;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function isDebugEnabled(enabledOverride?: boolean): boolean {
  if (typeof enabledOverride === "boolean") {
    return enabledOverride;
  }
  const cfg = config as {
    DEBUG_ENDPOINTS_ENABLED?: boolean;
    ENABLE_DEBUG_ROUTES?: boolean;
    NODE_ENV?: string;
  };
  if (typeof cfg.DEBUG_ENDPOINTS_ENABLED === "boolean") {
    return cfg.DEBUG_ENDPOINTS_ENABLED;
  }
  if (typeof cfg.ENABLE_DEBUG_ROUTES === "boolean") {
    return cfg.ENABLE_DEBUG_ROUTES;
  }
  return cfg.NODE_ENV !== "production";
}

function resolveExpectedKey(keyOverride?: string): string | undefined {
  if (keyOverride !== undefined) {
    return keyOverride;
  }
  const cfg = config as {
    DEBUG_API_KEY?: string;
    DEBUG_KEY?: string;
    ADMIN_API_KEY?: string;
  };
  return cfg.DEBUG_API_KEY ?? cfg.DEBUG_KEY ?? cfg.ADMIN_API_KEY;
}

/**
 * Reusable middleware for debug routes (#353):
 * 1. Enforces explicit enablement before inspecting credentials.
 * 2. Verifies the supplied debug key using constant-time SHA-256 digests.
 */
export function requireDebugAuth(options: DebugAuthOptions = {}) {
  const headerName = (options.headerName ?? "x-debug-key").toLowerCase();

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!isDebugEnabled(options.enabled)) {
      next(new AppError("NOT_FOUND", "Not found"));
      return;
    }

    const expectedKey = resolveExpectedKey(options.expectedKey);
    const providedKey = req.headers[headerName];

    if (
      !expectedKey ||
      typeof providedKey !== "string" ||
      providedKey.length === 0 ||
      !timingSafeEqual(sha256Digest(providedKey), sha256Digest(expectedKey))
    ) {
      next(new AppError("UNAUTHORIZED", "Unauthorized"));
      return;
    }

    next();
  };
}