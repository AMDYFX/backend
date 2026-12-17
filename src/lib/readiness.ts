import type { DependencyCheck, DependencyStatus } from "./probes.js";

/**
 * Policy when no dependency checks are registered (#354):
 * Fail closed by returning `"error"` rather than relying on `Array.every` returning
 * `true` for an empty collection. An empty check set indicates missing/unwired
 * readiness probes, so traffic should not be routed until at least one check is
 * registered and healthy.
 */
export const EMPTY_READINESS_CHECKS_STATUS: DependencyStatus = "error";

/**
 * Computes the overall readiness status from a map of dependency probe results.
 *
 * - Returns `EMPTY_READINESS_CHECKS_STATUS` (`"error"`) when `checks` has no entries.
 * - Returns `"ok"` only when at least one check exists and every check has `status === "ok"`.
 * - Returns `"error"` if any check is not `"ok"`.
 */
export function overallReadinessStatus(
  checks: Record<string, DependencyCheck> | null | undefined,
): DependencyStatus {
  if (!checks) {
    return EMPTY_READINESS_CHECKS_STATUS;
  }

  const entries = Object.values(checks);
  if (entries.length === 0) {
    return EMPTY_READINESS_CHECKS_STATUS;
  }

  return entries.every((check) => check.status === "ok") ? "ok" : "error";
}