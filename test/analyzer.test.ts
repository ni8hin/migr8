import { describe, expect, it } from "vitest";
import { analyzeMigration, isBinaryCompatibleWidening } from "../src/analysis/analyzer.js";
import { planSafeChange } from "../src/analysis/safe-plans.js";
import type { SchemaSnapshot, TableInfo } from "../src/schema/types.js";

function table(name: string, rows: number, extra: Partial<TableInfo> = {}): TableInfo {
  return {
    schema: "public",
    name,
    kind: "r",
    estimatedRows: rows,
    totalBytes: rows * 100,
    columns: [
      { name: "id", type: "bigint", nullable: false, default: null, identity: "d", generated: null, position: 1 },
      { name: "full_name", type: "character varying(100)", nullable: true, default: null, identity: "", generated: null, position: 2 },
      { name: "email", type: "text", nullable: false, default: null, identity: "", generated: null, position: 3 },
      { name: "status", type: "text", nullable: false, default: "'active'::text", identity: "", generated: null, position: 4 },
      { name: "created_at", type: "timestamp with time zone", nullable: false, default: "now()", identity: "", generated: null, position: 5 },
    ],
    constraints: [{ name: `${name}_pkey`, type: "p", definition: "PRIMARY KEY (id)", columns: ["id"], validated: true }],
    indexes: [
      { name: `${name}_pkey`, definition: `CREATE UNIQUE INDEX ${name}_pkey ON public.${name} USING btree (id)`, unique: true, primary: true, valid: true, constraint: `${name}_pkey`, columns: ["id"] },
      { name: `${name}_email_idx`, definition: `CREATE INDEX ${name}_email_idx ON public.${name} USING btree (email)`, unique: false, primary: false, valid: true, constraint: null, columns: ["email"] },
    ],
    ...extra,
  };
}

const snapshot: SchemaSnapshot = {
  migr8: 1,
  takenAt: "2026-01-01T00:00:00Z",
  source: "production",
  dialect: "postgres",
  serverVersion: "16.4",
  serverVersionNum: 160004,
  schemas: ["public"],
  tables: [table("users", 2_500_000), table("tags", 50)],
  enums: [{ schema: "public", name: "mood", values: ["happy", "sad"] }],
  sequences: [],
  views: [],
  extensions: ["plpgsql"],
};

const risk = (sql: string, snap: SchemaSnapshot | undefined = snapshot) => analyzeMigration(sql, { snapshot: snap }).overallRisk;

describe("risk matrix (from the product spec)", () => {
  it("add nullable column → low", () => {
    expect(risk("ALTER TABLE users ADD COLUMN profile_image text;")).toBe("low");
  });
  it("add index depends on table size", () => {
    expect(risk("CREATE INDEX users_created_at_idx ON users (created_at);")).toBe("high");
    expect(risk("CREATE INDEX tags_created_at_idx ON tags (created_at);")).toBe("medium");
    expect(risk("CREATE INDEX CONCURRENTLY users_created_at_idx ON users (created_at);")).toBe("low");
    expect(analyzeMigration("CREATE INDEX users_created_at_idx ON users (created_at);").overallRisk).toBe("medium");
  });
  it("drop a column → critical", () => {
    const a = analyzeMigration("ALTER TABLE users DROP COLUMN full_name;", { snapshot });
    expect(a.overallRisk).toBe("critical");
    expect(a.findings[0].dataLoss).toBe(true);
    expect(a.findings[0].breaksRunningApp).toBe(true);
    expect(a.rollback.sql[0]).toContain('ADD COLUMN IF NOT EXISTS full_name character varying(100)');
    expect(a.rollback.reversibility).toBe("partial");
  });
  it("change column type → high (unless binary-compatible widening)", () => {
    expect(risk("ALTER TABLE users ALTER COLUMN email TYPE varchar(50);")).toBe("high");
    expect(risk("ALTER TABLE users ALTER COLUMN full_name TYPE varchar(200);")).toBe("low");
    expect(risk("ALTER TABLE users ALTER COLUMN full_name TYPE text;")).toBe("low");
  });
  it("add NOT NULL to populated table → high, with a safer plan and data check", () => {
    const a = analyzeMigration("ALTER TABLE users ALTER COLUMN full_name SET NOT NULL;", { snapshot });
    expect(a.overallRisk).toBe("high");
    expect(a.findings[0].saferSql).toContain("NOT VALID");
    expect(a.dataChecks[0].query).toContain("IS NULL");
  });
  it("delete or recreate a table → critical", () => {
    expect(risk("DROP TABLE users;")).toBe("critical");
    expect(risk("TRUNCATE users;")).toBe("critical");
    expect(risk("DELETE FROM users;")).toBe("critical");
  });
});

describe("analyzer details", () => {
  it("rename column recommends expand/contract", () => {
    const a = analyzeMigration("ALTER TABLE users RENAME COLUMN full_name TO display_name;", { snapshot });
    expect(a.overallRisk).toBe("high");
    expect(a.findings[0].saferAlternative).toMatch(/expand\/contract/i);
    expect(a.rollback.sql).toEqual(["ALTER TABLE users RENAME COLUMN display_name TO full_name;"]);
  });

  it("NOT NULL column without default fails on populated tables; constant default is fine", () => {
    const a = analyzeMigration("ALTER TABLE users ADD COLUMN plan text NOT NULL;", { snapshot });
    expect(a.overallRisk).toBe("high");
    expect(a.findings.some((f) => f.willFail)).toBe(true);
    expect(risk("ALTER TABLE users ADD COLUMN plan text NOT NULL DEFAULT 'free';")).toBe("low");
    expect(risk("ALTER TABLE users ADD COLUMN token uuid DEFAULT gen_random_uuid();")).toBe("high");
  });

  it("everything on a table created in the same migration is low risk", () => {
    const a = analyzeMigration(
      `CREATE TABLE posts (id bigint PRIMARY KEY, title text);
       CREATE INDEX posts_title_idx ON posts (title);
       ALTER TABLE posts ALTER COLUMN title SET NOT NULL;
       ALTER TABLE posts ADD CONSTRAINT posts_title_check CHECK (length(title) > 0);`,
      { snapshot },
    );
    expect(a.overallRisk).toBe("low");
    expect(a.rollback.sql[a.rollback.sql.length - 1]).toBe("DROP TABLE IF EXISTS posts;");
  });

  it("detects missing objects", () => {
    const a = analyzeMigration("ALTER TABLE nope ADD COLUMN x int; ALTER TABLE users DROP COLUMN ghost;", { snapshot });
    expect(a.findings.filter((f) => f.willFail).map((f) => f.code).sort()).toEqual(["column_not_found", "table_not_found"]);
    expect(analyzeMigration("ALTER TABLE users ADD COLUMN email text;", { snapshot }).findings[0].code).toBe("column_exists");
  });

  it("foreign keys: NOT VALID is low, plain is high on large tables, with orphan data check", () => {
    expect(risk("ALTER TABLE users ADD CONSTRAINT users_tag_fk FOREIGN KEY (tag_id) REFERENCES tags(id) NOT VALID;")).toBe("low");
    const a = analyzeMigration("ALTER TABLE users ADD CONSTRAINT users_tag_fk FOREIGN KEY (tag_id) REFERENCES tags(id);", { snapshot });
    expect(a.overallRisk).toBe("high");
    expect(a.dataChecks[0].query).toContain("NOT EXISTS");
  });

  it("flags mixed transactional / non-transactional migrations and strips BEGIN/COMMIT", () => {
    const a = analyzeMigration("BEGIN; ALTER TABLE users ADD COLUMN a int; CREATE INDEX CONCURRENTLY users_a_idx ON users (a); COMMIT;", { snapshot });
    expect(a.transactional).toBe(false);
    expect(a.nonTransactionalStatements).toEqual([2]);
    expect(a.strippedStatements).toEqual([0, 3]);
    expect(a.findings.some((f) => f.code === "mixed_transactionality")).toBe(true);
  });

  it("generates a full rollback in reverse order", () => {
    const a = analyzeMigration(
      `ALTER TABLE users ADD COLUMN profile_image text;
       CREATE INDEX users_created_at_idx ON users (created_at);
       ALTER TABLE users ALTER COLUMN status SET DEFAULT 'new';`,
      { snapshot },
    );
    expect(a.rollback.sql).toEqual([
      "ALTER TABLE users ALTER COLUMN status SET DEFAULT 'active'::text;",
      "DROP INDEX IF EXISTS users_created_at_idx;",
      "ALTER TABLE users DROP COLUMN IF EXISTS profile_image;",
    ]);
    expect(a.rollback.reversibility).toBe("full");
  });

  it("never throws on garbage input", () => {
    const a = analyzeMigration("this is ;; not ' sql $$ at all");
    expect(a.statementCount).toBeGreaterThan(0);
    expect(a.overallRisk).toBe("medium");
  });

  it("widening detection", () => {
    expect(isBinaryCompatibleWidening("character varying(10)", "varchar(20)")).toBe(true);
    expect(isBinaryCompatibleWidening("character varying(20)", "varchar(10)")).toBe(false);
    expect(isBinaryCompatibleWidening("numeric(10,2)", "numeric(12,2)")).toBe(true);
    expect(isBinaryCompatibleWidening("integer", "bigint")).toBe(false);
  });
});

describe("safe change plans", () => {
  it("rename column uses expand/contract with triggers and batches", () => {
    const p = planSafeChange({ kind: "rename_column", table: "users", column: "full_name", newName: "display_name" }, snapshot);
    expect(p.phases.map((x) => x.type)).toEqual(["migration", "backfill", "deploy", "verify", "migration"]);
    expect(p.phases[0].sql).toContain("ADD COLUMN IF NOT EXISTS display_name character varying(100)");
    expect(p.phases[1].sql).toContain("LIMIT 5000");
    expect(p.phases[4].sql).toContain("DROP COLUMN full_name");
  });
  it("requires mandatory inputs", () => {
    expect(() => planSafeChange({ kind: "rename_column", table: "users", column: "full_name" })).toThrow(/newName/);
  });
});
