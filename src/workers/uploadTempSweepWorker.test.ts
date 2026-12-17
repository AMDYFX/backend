import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UploadTempSweepResult } from "../middleware/uploadGuards.js";

const m = vi.hoisted(() => ({
  sweep: vi.fn(),
  recordWorkerPass: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../config.js", () => ({
  config: { UPLOAD_TEMP_SWEEP_INTERVAL_MS: 1_000 },
}));

vi.mock("../lib/logger.js", () => ({
  getLogger: () => m.logger,
}));

vi.mock("../middleware/uploadGuards.js", () => ({
  sweepStaleUploadTempFiles: m.sweep,
}));

vi.mock("../lib/workerStatus.js", () => ({
  recordWorkerPass: m.recordWorkerPass,
}));

import {
  startUploadTempSweepWorker,
  stopUploadTempSweepWorker,
} from "./uploadTempSweepWorker.js";

const result: UploadTempSweepResult = {
  scanned: 0,
  removed: 0,
  keptActive: 0,
  errors: 0,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  m.sweep.mockResolvedValue(result);
});

afterEach(() => {
  stopUploadTempSweepWorker();
  vi.useRealTimers();
});

describe("upload temp sweep worker lifecycle", () => {
  it("skips overlapping interval ticks while a sweep is in flight", async () => {
    let resolveSweep!: (value: UploadTempSweepResult) => void;
    m.sweep.mockImplementationOnce(
      () =>
        new Promise<UploadTempSweepResult>((resolve) => {
          resolveSweep = resolve;
        }),
    );

    startUploadTempSweepWorker(1_000);
    expect(m.sweep).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(m.sweep).toHaveBeenCalledTimes(1);

    resolveSweep(result);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.sweep).toHaveBeenCalledTimes(2);
  });

  it("releases the in-flight guard after a rejected sweep", async () => {
    m.sweep.mockRejectedValueOnce(new Error("storage unavailable"));

    startUploadTempSweepWorker(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(m.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "upload_temp_sweep_tick_error" }),
      "upload temp sweep tick failed",
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(m.sweep).toHaveBeenCalledTimes(2);
  });

  it("does not start future sweeps after stopping", async () => {
    let resolveSweep!: (value: UploadTempSweepResult) => void;
    m.sweep.mockImplementationOnce(
      () =>
        new Promise<UploadTempSweepResult>((resolve) => {
          resolveSweep = resolve;
        }),
    );

    startUploadTempSweepWorker(1_000);
    stopUploadTempSweepWorker();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(m.sweep).toHaveBeenCalledTimes(1);

    resolveSweep(result);
    await vi.advanceTimersByTimeAsync(0);
  });
});
