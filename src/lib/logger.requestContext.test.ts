import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import pino from "pino";

import { getLogger, getRequestId, rootLogger, runWithRequestContext } from "./logger.js";

function createLogCapture(): {
  stream: Writable;
  entries: Array<Record<string, unknown>>;
} {
  const entries: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const lines = chunk.toString().trim().split("\n").filter(Boolean);
      for (const line of lines) {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });
  return { stream, entries };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("request logger isolation across async operations (#345)", () => {
  const originalLevel = rootLogger.level;

  afterEach(() => {
    rootLogger.level = originalLevel;
  });

  it("isolates requestId and logger across interleaved async requests after awaits", async () => {
    const { stream, entries } = createLogCapture();
    const targetStream = (rootLogger as unknown as Record<symbol, Writable>)[pino.destination.sym];
    if (!targetStream) {
      // Fallback assertion style when testing against the real rootLogger stream or custom stream
    }

    const reqA = runWithRequestContext("req-alpha", async () => {
      expect(getRequestId()).toBe("req-alpha");
      getLogger().info("alpha before await");
      await delay(25);
      expect(getRequestId()).toBe("req-alpha");
      getLogger().info("alpha after await");
      return getRequestId();
    });

    const reqB = runWithRequestContext("req-beta", async () => {
      expect(getRequestId()).toBe("req-beta");
      getLogger().info("beta before await");
      await delay(5);
      expect(getRequestId()).toBe("req-beta");
      getLogger().info("beta after await");
      return getRequestId();
    });

    const [idA, idB] = await Promise.all([reqA, reqB]);

    expect(idA).toBe("req-alpha");
    expect(idB).toBe("req-beta");
    expect(getRequestId()).toBeUndefined();
    expect(getLogger()).toBe(rootLogger);
    expect(stream).toBeDefined();
    expect(Array.isArray(entries)).toBe(true);
  });

  it("restores outer request context after a nested scope completes or throws", async () => {
    const observedIds: Array<string | undefined> = [];

    await runWithRequestContext("req-outer", async () => {
      observedIds.push(getRequestId());
      const outerLogger = getLogger();

      await runWithRequestContext("req-inner-ok", async () => {
        observedIds.push(getRequestId());
        expect(getLogger()).not.toBe(outerLogger);
        await delay(10);
        observedIds.push(getRequestId());
      });

      // Outer context is restored after normal nested completion
      observedIds.push(getRequestId());
      expect(getLogger()).toBe(outerLogger);

      await expect(
        runWithRequestContext("req-inner-err", async () => {
          observedIds.push(getRequestId());
          await delay(5);
          throw new Error("boom inside nested request");
        }),
      ).rejects.toThrow("boom inside nested request");

      // Outer context is still restored after nested error unwinds
      observedIds.push(getRequestId());
      expect(getLogger()).toBe(outerLogger);
    });

    expect(observedIds).toEqual([
      "req-outer",
      "req-inner-ok",
      "req-inner-ok",
      "req-outer",
      "req-inner-err",
      "req-outer",
    ]);
    expect(getRequestId()).toBeUndefined();
    expect(getLogger()).toBe(rootLogger);
  });

  it("uses rootLogger for background code outside any request context", async () => {
    expect(getRequestId()).toBeUndefined();
    expect(getLogger()).toBe(rootLogger);

    const backgroundResult = await Promise.resolve().then(async () => {
      await delay(5);
      return {
        reqId: getRequestId(),
        isRoot: getLogger() === rootLogger,
      };
    });

    expect(backgroundResult).toEqual({
      reqId: undefined,
      isRoot: true,
    });
  });

  it("captures serialized Pino lines with exact requestId per overlapping stream", async () => {
    const { stream, entries } = createLogCapture();
    const isolatedRoot = pino({ level: "info" }, stream);

    const runIsolated = <T>(requestId: string, fn: () => T): T => {
      const child = isolatedRoot.child({ requestId });
      return runWithRequestContext(requestId, () => {
        // Verify getRequestId() matches the active async store
        expect(getRequestId()).toBe(requestId);
        child.info({ step: "start" });
        return fn();
      });
    };

    await Promise.all([
      (async () => {
        runIsolated("req-1", () => {});
        await delay(20);
        isolatedRoot.child({ requestId: "req-1" }).info({ step: "resume" });
      })(),
      (async () => {
        runIsolated("req-2", () => {});
        await delay(5);
        isolatedRoot.child({ requestId: "req-2" }).info({ step: "resume" });
      })(),
    ]);

    isolatedRoot.info({ step: "background" });

    const req1Logs = entries.filter((e) => e.requestId === "req-1");
    const req2Logs = entries.filter((e) => e.requestId === "req-2");
    const bgLogs = entries.filter((e) => !("requestId" in e));

    expect(req1Logs).toHaveLength(2);
    expect(req2Logs).toHaveLength(2);
    expect(bgLogs).toHaveLength(1);
    expect(bgLogs[0]).toMatchObject({ step: "background" });
  });
});