import { describe, expect, it } from "vitest";
import { splitStatements } from "../src/sql/splitter.js";
import { parseStatement } from "../src/sql/parse.js";

describe("splitStatements", () => {
  it("ignores semicolons inside strings, identifiers, comments and dollar quotes", () => {
    const sql = `
      -- leading comment; with semicolon
      INSERT INTO t (a) VALUES ('x;y'), (E'it\\'s;');
      CREATE TABLE "we;ird" (id int);
      /* block ; /* nested ; */ still comment */
      CREATE FUNCTION f() RETURNS int AS $body$ BEGIN RETURN 1; END; $body$ LANGUAGE plpgsql;
      DO $$ BEGIN PERFORM 1; END $$;
      SELECT 'a''b;c'
    `;
    const st = splitStatements(sql);
    expect(st.map((s) => s.sql.split(/\s+/)[0].toUpperCase())).toEqual(["INSERT", "CREATE", "CREATE", "DO", "SELECT"]);
    expect(st[1].sql).toContain('"we;ird"');
    expect(st[2].sql).toContain("END; $body$");
  });

  it("reports start lines and drops comment-only fragments", () => {
    const st = splitStatements("-- only comment;\n\nALTER TABLE a ADD COLUMN b int;\n-- trailing");
    expect(st).toHaveLength(1);
    expect(st[0].line).toBe(3);
  });

  it("handles a final statement without semicolon and empty input", () => {
    expect(splitStatements("SELECT 1")).toHaveLength(1);
    expect(splitStatements("   \n -- nothing\n")).toHaveLength(0);
  });
});

describe("parseStatement", () => {
  it("parses ALTER TABLE with several actions", () => {
    const p = parseStatement(`ALTER TABLE public."Users" ADD COLUMN profile_image text, ALTER COLUMN name SET NOT NULL, DROP COLUMN IF EXISTS legacy CASCADE`);
    expect(p.kind).toBe("alter_table");
    if (p.kind !== "alter_table") return;
    expect(p.table).toEqual({ schema: "public", name: "Users" });
    expect(p.actions.map((a) => a.kind)).toEqual(["add_column", "set_not_null", "drop_column"]);
    const drop = p.actions[2];
    expect(drop.kind === "drop_column" && drop.ifExists && drop.cascade).toBe(true);
  });

  it("detects volatile defaults, identity and NOT NULL in ADD COLUMN", () => {
    const p = parseStatement("ALTER TABLE t ADD COLUMN token uuid NOT NULL DEFAULT gen_random_uuid()");
    if (p.kind !== "alter_table") throw new Error("expected alter_table");
    const a = p.actions[0];
    expect(a.kind).toBe("add_column");
    if (a.kind !== "add_column") return;
    expect(a.notNull).toBe(true);
    expect(a.volatileDefault).toBe(true);
    expect(a.type).toBe("uuid");

    const s = parseStatement("ALTER TABLE t ADD COLUMN id bigserial");
    if (s.kind !== "alter_table" || s.actions[0].kind !== "add_column") throw new Error();
    expect(s.actions[0].identity).toBe(true);
  });

  it("parses CREATE INDEX variants", () => {
    const p = parseStatement("CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS users_email_key ON ONLY users USING btree (lower(email), id) WHERE deleted_at IS NULL");
    expect(p).toMatchObject({ kind: "create_index", unique: true, concurrently: true, ifNotExists: true, name: "users_email_key", partial: true });
    const anon = parseStatement("CREATE INDEX ON users (created_at)");
    expect(anon).toMatchObject({ kind: "create_index", name: null, columns: ["created_at"] });
  });

  it("parses constraints, renames, enums and DML", () => {
    expect(parseStatement("ALTER TABLE o ADD CONSTRAINT o_user_fk FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID")).toMatchObject({
      kind: "alter_table",
      actions: [{ kind: "add_constraint", ctype: "foreign", notValid: true, name: "o_user_fk", columns: ["user_id"], references: { name: "users" } }],
    });
    expect(parseStatement("ALTER TABLE users RENAME COLUMN full_name TO display_name")).toMatchObject({
      actions: [{ kind: "rename_column", from: "full_name", to: "display_name" }],
    });
    expect(parseStatement("ALTER TYPE mood ADD VALUE IF NOT EXISTS 'meh'")).toMatchObject({ kind: "alter_type_add_value", value: "meh" });
    expect(parseStatement("CREATE TYPE mood AS ENUM ('a', 'b''c')")).toMatchObject({ kind: "create_enum", values: ["a", "b'c"] });
    expect(parseStatement("DELETE FROM users")).toMatchObject({ kind: "delete", hasWhere: false });
    expect(parseStatement("WITH x AS (SELECT 1) UPDATE users SET a = 1 WHERE id IN (SELECT 1)")).toMatchObject({ kind: "update", hasWhere: true });
    expect(parseStatement("begin")).toMatchObject({ kind: "transaction_control" });
    expect(parseStatement("totally not sql")).toMatchObject({ kind: "unknown" });
  });
});
