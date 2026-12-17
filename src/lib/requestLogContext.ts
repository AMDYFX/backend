import type { Request } from "express";

const SAFE_QUERY_KEYS = new Set([
  "limit",
  "maxPrice",
  "minPrice",
  "offset",
  "owner",
  "page",
  "resourceType",
  "sort",
  "verificationStatus",
]);

export type LogQueryValue = string | string[] | number | boolean;

export interface RequestLogContext {
  path: string;
  query?: Record<string, LogQueryValue>;
}

function isSafeQueryValue(value: unknown): value is string | string[] {
  return (
    typeof value === "string" ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"))
  );
}

function summarizeSearchParam(rawSearch: unknown): {
  hasSearch: boolean;
  searchCount: number;
  searchLength: number;
} {
  if (!isSafeQueryValue(rawSearch)) {
    return { hasSearch: false, searchCount: 0, searchLength: 0 };
  }

  const values = Array.isArray(rawSearch) ? rawSearch : [rawSearch];
  const nonEmptyValues = values.filter((v) => v.trim().length > 0);
  const searchLength = values.reduce((acc, v) => acc + v.length, 0);

  return {
    hasSearch: nonEmptyValues.length > 0,
    searchCount: values.length,
    searchLength,
  };
}

export function getRequestLogContext(req: Request): RequestLogContext {
  const rawQuery = req.query ?? {};

  const query: Record<string, LogQueryValue> = Object.fromEntries(
    Object.entries(rawQuery).filter(
      ([key, value]) => SAFE_QUERY_KEYS.has(key) && isSafeQueryValue(value),
    ),
  );

  if ("search" in rawQuery) {
    const summary = summarizeSearchParam(rawQuery.search);
    query.hasSearch = summary.hasSearch;
    query.searchCount = summary.searchCount;
    query.searchLength = summary.searchLength;
  }

  return {
    path: req.path,
    ...(Object.keys(query).length > 0 ? { query } : {}),
  };
}