import { beforeEach, describe, expect, it, vi } from "vitest";

const { updatedRows, updates } = vi.hoisted(() => ({
  updatedRows: { rows: [] as Array<{ id: string }> },
  updates: [] as Array<Record<string, unknown>>,
}));

vi.mock("../db/client.js", () => ({
  db: {
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return {
          where: () => ({
            returning: () => Promise.resolve(updatedRows.rows),
          }),
        };
      },
    }),
  },
}));

import { enqueueThumbnailJob } from "./workerQueue.js";

describe("enqueueThumbnailJob", () => {
  beforeEach(() => {
    updatedRows.rows = [];
    updates.length = 0;
  });

  it("reports a skipped outcome when the resource was deleted", async () => {
    const outcome = await enqueueThumbnailJob({ resourceId: "deleted-resource" });

    expect(outcome).toEqual({ status: "skipped", reason: "resource_missing" });
    expect(updates).toEqual([{ thumbnailStatus: "pending" }]);
  });

  it("reports a queued outcome when the resource exists", async () => {
    updatedRows.rows = [{ id: "existing-resource" }];

    const outcome = await enqueueThumbnailJob({ resourceId: "existing-resource" });

    expect(outcome).toEqual({ status: "queued" });
  });
});
