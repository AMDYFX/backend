import { beforeEach, describe, expect, it, vi } from "vitest";

import { pollTransactionStatus } from "./registryClient.js";

describe("pollTransactionStatus", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stops immediately on a permanent invalid request", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32600, message: "Invalid Request" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await expect(
      pollTransactionStatus("hash-invalid", { maxAttempts: 5, intervalMs: 0 }),
    ).resolves.toEqual({ status: "FAILED", txHash: "hash-invalid" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("continues after a transient error and returns success", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32603, message: "Internal error" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { status: "SUCCESS" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    await expect(
      pollTransactionStatus("hash-retry", { maxAttempts: 5, intervalMs: 0 }),
    ).resolves.toEqual({ status: "SUCCESS", txHash: "hash-retry" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps repeated NOT_FOUND responses pending and exhausts the attempt budget", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { status: "NOT_FOUND" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await expect(
      pollTransactionStatus("hash-missing", { maxAttempts: 3, intervalMs: 0 }),
    ).resolves.toEqual({ status: "PENDING", txHash: "hash-missing" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("bounds a stalled response header fetch and disposes its timeout", async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
        }),
    );

    const resultPromise = pollTransactionStatus("hash-stalled-headers", {
      maxAttempts: 1,
      intervalMs: 0,
      timeoutMs: 20,
    });

    await vi.advanceTimersByTimeAsync(20);
    await expect(resultPromise).resolves.toEqual({
      status: "PENDING",
      txHash: "hash-stalled-headers",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });

  it("bounds a stalled JSON body and returns pending", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    } as Response);

    const resultPromise = pollTransactionStatus("hash-stalled-body", {
      maxAttempts: 1,
      intervalMs: 0,
      timeoutMs: 20,
    });

    await vi.advanceTimersByTimeAsync(20);
    await expect(resultPromise).resolves.toEqual({
      status: "PENDING",
      txHash: "hash-stalled-body",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts during the polling delay and runs no later attempt", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchMock = vi.spyOn(globalThis, "fetch");

    const resultPromise = pollTransactionStatus("hash-aborted-sleep", {
      maxAttempts: 3,
      intervalMs: 100,
      timeoutMs: 20,
      signal: controller.signal,
    });

    controller.abort(new DOMException("Client disconnected", "AbortError"));

    await expect(resultPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts an outstanding fetch and runs no later attempt", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
        }),
    );

    const resultPromise = pollTransactionStatus("hash-aborted-fetch", {
      maxAttempts: 3,
      intervalMs: 0,
      timeoutMs: 1_000,
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new DOMException("Client disconnected", "AbortError"));

    await expect(resultPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
