import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSelect, mockFrom, mockWhere, mockOrderBy, mockLimit } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockFrom: vi.fn(),
  mockWhere: vi.fn(),
  mockOrderBy: vi.fn(),
  mockLimit: vi.fn(),
}));

vi.mock("../src/db/client.js", () => ({
  db: { select: mockSelect },
}));

vi.mock("../src/config.js", () => ({
  config: { REGISTRY_CONTRACT_ID: "test-contract" },
}));

vi.mock("../src/services/registryClient.js", () => ({
  NETWORK_PASSPHRASE: "test-network",
  registryClient: {},
  registryKeypair: { publicKey: () => "GTEST" },
}));

vi.mock("@stellar/stellar-sdk", () => ({
  contract: { basicNodeSigner: vi.fn() },
}));

import { PgDialect } from "drizzle-orm/pg-core";
import { resources } from "../src/db/schema.js";
import { scanListedResources } from "./backfill-registry.js";

describe("scanListedResources()", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const query = {
      from: mockFrom,
      where: mockWhere,
      orderBy: mockOrderBy,
      limit: mockLimit,
    };
    mockSelect.mockReturnValue(query);
    mockFrom.mockReturnValue(query);
    mockWhere.mockReturnValue(query);
    mockOrderBy.mockReturnValue(query);
  });

  it("scans bounded keyset pages in stable order and counts mixed registration states", async () => {
    mockLimit
      .mockResolvedValueOnce([
        {
          id: "r-a",
          title: "Registered",
          price: "1",
          description: null,
          contentHash: null,
          mimeType: null,
          onchainStatus: "registered",
        },
        {
          id: "r-b",
          title: "Failed",
          price: "2",
          description: null,
          contentHash: null,
          mimeType: null,
          onchainStatus: "failed",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "r-c",
          title: "New",
          price: "3",
          description: null,
          contentHash: null,
          mimeType: null,
          onchainStatus: "none",
        },
      ]);
    const candidates: string[] = [];

    const totals = await scanListedResources(async (resource) => {
      candidates.push(resource.id);
    }, 2);

    expect(totals).toEqual({ totalListed: 3, alreadyRegistered: 1, needsRegistration: 2 });
    expect(candidates).toEqual(["r-b", "r-c"]);
    expect(mockLimit.mock.calls.map(([limit]) => limit)).toEqual([2, 2]);
    expect(mockSelect.mock.calls[0][0]).toEqual({
      id: resources.id,
      title: resources.title,
      price: resources.price,
      description: resources.description,
      contentHash: resources.contentHash,
      mimeType: resources.mimeType,
      onchainStatus: resources.onchainStatus,
    });

    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(mockOrderBy.mock.calls[0][0]).sql).toMatch(/"id" asc/i);
    const secondPageFilter = dialect.sqlToQuery(mockWhere.mock.calls[1][0]);
    expect(secondPageFilter.params).toContain("r-b");
    expect(secondPageFilter.sql).toContain(">");
  });
});
