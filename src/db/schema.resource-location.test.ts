import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { resources } from "./schema.js";
import {
  canonicalSql,
  databaseColumnDefault,
  difference,
  expectedIndexes,
} from "../../scripts/check-schema-drift.js";

const dialect = new PgDialect();

const backingCheck = () => {
  const check = getTableConfig(resources).checks.find(
    (item) => item.name === "resources_backing_shape_valid",
  );
  if (!check) throw new Error("resources_backing_shape_valid check is missing");
  return dialect.sqlToQuery(check.value).sql.replace(/\s+/g, " ");
};

describe("schema column default comparison", () => {
  const describeColumn = (column: {
    type: string;
    nullable: boolean;
    default: string | null;
  }) =>
    `${column.type}${column.nullable ? " nullable" : " not null"} default ${canonicalSql(column.default ?? "")}`;

  it("accepts equivalent PostgreSQL boolean and timestamp rendering", () => {
    expect(canonicalSql("false")).toBe(canonicalSql("false::boolean"));
    expect(canonicalSql("now()")).toBe(canonicalSql("now()"));
  });

  it("reports changed boolean and removed timestamp defaults", () => {
    const expected = new Map([
      [
        "listed",
        { type: "boolean", nullable: false, default: "false" },
      ],
      [
        "created_at",
        { type: "timestamp with time zone", nullable: false, default: "now()" },
      ],
    ]);
    const actual = new Map([
      [
        "listed",
        { type: "boolean", nullable: false, default: "true::boolean" },
      ],
      [
        "created_at",
        { type: "timestamp with time zone", nullable: false, default: null },
      ],
    ]);

    const errors = difference("column", expected, actual, describeColumn);

    expect(errors).toHaveLength(2);
    expect(errors.join("\n")).toContain("listed");
    expect(errors.join("\n")).toContain("created_at");
  });

  it("excludes client-only runtime defaults", () => {
    expect(
      databaseColumnDefault({
        hasDefault: false,
        default: undefined,
        defaultFn: () => "client-only",
      }),
    ).toBeNull();
  });
});

describe("schema partial index comparison", () => {
  const expected = expectedIndexes().find(
    (item) => item.name === "idx_payments_pending_paid_at",
  );
  if (!expected) throw new Error("idx_payments_pending_paid_at index is missing");

  const describeIndex = (item: (typeof expected)) =>
    `${item.unique ? "unique " : ""}${item.method}(${item.columns.join(",")}) where ${canonicalSql(item.predicate ?? "")}`;

  it("matches the rendered Drizzle predicate against pg_get_expr", () => {
    const actual = {
      ...expected,
      predicate: "(status = 'pending'::text)",
    };

    expect(canonicalSql(expected.predicate ?? "")).toBe(canonicalSql(actual.predicate));
  });

  it("reports a named difference when the partial condition is removed", () => {
    const actual = { ...expected, predicate: null };

    const errors = difference(
      "index",
      new Map([[expected.name, expected]]),
      new Map([[actual.name, actual]]),
      describeIndex,
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("index idx_payments_pending_paid_at differs:");
  });

  it("reports a named difference when the partial condition changes", () => {
    const actual = {
      ...expected,
      predicate: "(status = 'settled'::text)",
    };

    const errors = difference(
      "index",
      new Map([[expected.name, expected]]),
      new Map([[actual.name, actual]]),
      describeIndex,
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("index idx_payments_pending_paid_at differs:");
  });
});

describe("schema foreign key action comparison", () => {
  it("matches cascade rules regardless of declaration order", () => {
    const deleteThenUpdate =
      "FOREIGN KEY (resource_id) REFERENCES resources (id) ON DELETE CASCADE ON UPDATE CASCADE";
    const updateThenDelete =
      "FOREIGN KEY (resource_id) REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE";

    expect(canonicalSql(deleteThenUpdate)).toBe(canonicalSql(updateThenDelete));
  });

  it("detects a changed delete action", () => {
    const cascade =
      "FOREIGN KEY (resource_id) REFERENCES resources (id) ON DELETE CASCADE";
    const restrict =
      "FOREIGN KEY (resource_id) REFERENCES resources (id) ON DELETE RESTRICT";

    expect(canonicalSql(cascade)).not.toBe(canonicalSql(restrict));
  });

  it("treats implicit and explicit NO ACTION consistently", () => {
    const implicit =
      "FOREIGN KEY (resource_id) REFERENCES resources (id)";
    const explicit =
      "FOREIGN KEY (resource_id) REFERENCES resources (id) ON DELETE NO ACTION ON UPDATE NO ACTION";

    expect(canonicalSql(implicit)).toBe(canonicalSql(explicit));
  });
});

describe("resource backing-location invariants (#175)", () => {
  it("declares the three valid shapes in the schema check", () => {
    const sql = backingCheck();

    // Staged file: no backing location yet.
    expect(sql).toContain(
      "resource_type\" = 'file' AND \"resources\".\"storage_path\" IS NULL AND \"resources\".\"external_url\" IS NULL",
    );
    // Finalized file: stored object, no external URL.
    expect(sql).toContain(
      "resource_type\" = 'file' AND \"resources\".\"storage_path\" IS NOT NULL AND \"resources\".\"external_url\" IS NULL",
    );
    // Link: external URL, no stored object.
    expect(sql).toContain(
      "resource_type\" = 'link' AND \"resources\".\"storage_path\" IS NULL AND \"resources\".\"external_url\" IS NOT NULL",
    );
  });

  it("keeps both backing columns nullable for the staged upload transition", () => {
    const columns = new Map(getTableConfig(resources).columns.map((column) => [column.name, column]));

    expect(columns.get("resource_type")?.notNull).toBe(true);
    expect(columns.get("storage_path")?.notNull).toBe(false);
    expect(columns.get("external_url")?.notNull).toBe(false);
  });

  it("ships an idempotent migration and registers it in the drizzle journal", () => {
    const migration = readFileSync(
      new URL("../../drizzle/0027_resource_backing_invariants.sql", import.meta.url),
      "utf8",
    );
    const journal = JSON.parse(
      readFileSync(new URL("../../drizzle/meta/_journal.json", import.meta.url), "utf8"),
    );

    expect(migration).toContain('ADD CONSTRAINT "resources_backing_shape_valid" CHECK');
    expect(migration).toContain("EXCEPTION WHEN duplicate_object THEN null");
    expect(migration).toContain("UPDATE \"resources\"");
    expect(journal.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tag: "0027_resource_backing_invariants" }),
      ]),
    );
  });
});
