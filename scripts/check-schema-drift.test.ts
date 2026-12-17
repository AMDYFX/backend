import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { index, pgTable, text, unique } from "drizzle-orm/pg-core";
import { compareIndexes, expectedIndexes } from "./check-schema-drift.js";

const indexedTable = pgTable(
  "schema_drift_test",
  {
    id: text("id").notNull(),
    name: text("name").notNull(),
  },
  (table) => ({
    functional: index("idx_schema_drift_functional").on(sql`lower(${table.name})`),
    mixed: index("idx_schema_drift_mixed").on(table.id, sql`lower(${table.name})`),
    regular: index("idx_schema_drift_regular").on(table.id),
    compositeUnique: unique("uq_schema_drift_name_id").on(table.name, table.id),
  }),
);

describe("schema drift index comparison", () => {
  it("compares functional and mixed column/expression keys in order and reports expression drift", () => {
    const expected = expectedIndexes([indexedTable]);
    const functional = expected.find((item) => item.name === "idx_schema_drift_functional");
    const mixed = expected.find((item) => item.name === "idx_schema_drift_mixed");

    expect(functional?.keys).toHaveLength(1);
    expect(functional?.keys[0]).toContain("lower(");
    expect(mixed?.keys).toHaveLength(2);
    expect(mixed?.keys[0]).toBe("id");
    expect(mixed?.keys[1]).toContain("lower(");
    expect(compareIndexes(expected, expected)).toEqual([]);

    const actual = expected.map((item) => ({
      ...item,
      keys: item.keys.map((key) => key.replace("lower(", "upper(")),
    }));
    const differences = compareIndexes(expected, actual);

    expect(differences).toHaveLength(2);
    expect(differences.join("\n")).toContain("idx_schema_drift_functional");
    expect(differences.join("\n")).toContain("idx_schema_drift_mixed");
    expect(differences.join("\n")).toContain("upper(");
  });

  it("includes composite unique constraints as ordered backing indexes", () => {
    const expected = expectedIndexes([indexedTable]);
    const composite = expected.filter((item) => item.name === "uq_schema_drift_name_id");

    expect(composite).toHaveLength(1);
    expect(composite[0]).toMatchObject({
      unique: true,
      method: "btree",
      keys: ["name", "id"],
      predicate: null,
    });
    expect(compareIndexes(expected, expected)).toEqual([]);

    const actual = expected.map((item) =>
      item.name === "uq_schema_drift_name_id"
        ? { ...item, keys: [...item.keys].reverse() }
        : item,
    );
    const differences = compareIndexes(expected, actual);

    expect(differences).toHaveLength(1);
    expect(differences[0]).toContain("uq_schema_drift_name_id differs");
  });
});
