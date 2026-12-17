import { AsyncLocalStorage } from "node:async_hooks";
import { trace, context as otelContext, type Context } from "@opentelemetry/api";
import pino, { type Logger, type LoggerOptions } from "pino";

const VALID_LOG_LEVELS = new Set(["fatal", "error", "warn", "info", "debug", "trace", "silent"]);
const HEX_TRACE_ID = /^[0-9a-f]{32}$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";

function resolveLogLevel(): string {
  const raw = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (raw && VALID_LOG_LEVELS.has(raw)) {
    return raw;
  }
  return "info";
}

function getActiveTraceFields(otelCtx?: Context): { traceId?: string; spanId?: string } {
  const span = otelCtx ? trace.getSpan(otelCtx) : trace.getActiveSpan();
  const spanContext = span?.spanContext();
  if (!spanContext) {
    return {};
  }

  const traceId = spanContext.traceId;
  if (!HEX_TRACE_ID.test(traceId) || traceId === ZERO_TRACE_ID) {
    return {};
  }

  return {
    traceId,
    ...(spanContext.spanId ? { spanId: spanContext.spanId } : {}),
  };
}

const loggerOptions: LoggerOptions = {
  level: resolveLogLevel(),
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      "password",
      "secret",
      "token",
      "apiKey",
      "api_key",
      "authorization",
      "*.password",
      "*.secret",
      "*.token",
      "*.apiKey",
      "*.api_key",
      "*.authorization",
    ],
    censor: "[REDACTED]",
  },
  // Stamps the active OTel trace id onto every log line (#307) so logs and
  // traces can be correlated. Returns {} when no valid active span exists
  // so traceId is omitted rather than stamped with stale or zero values.
  mixin() {
    return getActiveTraceFields();
  },
};

export const rootLogger: Logger = pino(loggerOptions);

export type RequestContext = {
  requestId: string;
  log: Logger;
};

const requestContext = new AsyncLocalStorage<RequestContext>();

/** Request-scoped logger when inside request middleware; otherwise the root logger. */
export function getLogger(): Logger {
  return requestContext.getStore()?.log ?? rootLogger;
}

export function getRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}

export function runWithRequestContext<T>(requestId: string, fn: () => T): T {
  const log = rootLogger.child({ requestId });
  return requestContext.run({ requestId, log }, fn);
}

export function runWithTraceContext<T>(otelCtx: Context, fn: () => T): T {
  return otelContext.with(otelCtx, fn);
}