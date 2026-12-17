import type { Response } from "express";
import { describe, expect, it } from "vitest";
import { getRequestSignal, setRequestSignal } from "./requestAbort.js";

function createResponse(): Response {
  return { locals: {} } as unknown as Response;
}

describe("request abort signal", () => {
  it("returns undefined before assignment and returns the latest assigned signal", () => {
    const response = createResponse();
    const original = new AbortController().signal;
    const replacement = new AbortController().signal;

    expect(getRequestSignal(response)).toBeUndefined();

    setRequestSignal(response, original);
    expect(getRequestSignal(response)).toBe(original);

    setRequestSignal(response, replacement);
    expect(getRequestSignal(response)).toBe(replacement);
  });

  it("keeps concurrent response signals independent when one is aborted", () => {
    const firstResponse = createResponse();
    const secondResponse = createResponse();
    const firstController = new AbortController();
    const secondController = new AbortController();

    setRequestSignal(firstResponse, firstController.signal);
    setRequestSignal(secondResponse, secondController.signal);

    firstController.abort();

    expect(getRequestSignal(firstResponse)?.aborted).toBe(true);
    expect(getRequestSignal(secondResponse)).toBe(secondController.signal);
    expect(getRequestSignal(secondResponse)?.aborted).toBe(false);
  });
});
