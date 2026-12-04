import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeMigration } from "../src/analysis/analyzer.js";
import { loadConfig } from "../src/config.js";
import { disposePglite, openDb } from "../src/db/connection.js";
import { createServer, projectFile } from "../src/server.js";
import { parseStatement } from "../src/sql/parse.js";
import { splitStatements } from "../src/sql/splitter.js";

describe("statement splitting cannot hide statements", () => {
  it("only treats BEGIN ATOMIC as a body inside CREATE FUNCTION/PROCEDURE", () => {
    const sneaky = "BEGIN ATOMIC; DROP TABLE users; END;";
    const st = splitStatements(sneaky);
    expect(st.map((s) => s.sql)).toEqual(["BEGIN ATOMIC", "DROP TABLE users", "END"]);
    expect(analyzeMigration(sneaky).overallRisk).toBe("critical");

    const legit = "CREATE FUNCTION one() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END; SELECT one();";
    expect(splitStatements(legit)).toHaveLength(2);
  });

  it("execution refuses strings that contain more than one statement", async () => {
    const url = "pglite://memory/exec-one";
    const db = await openDb(url);
    await expect(db.execOne("SELECT 1; SELECT 2")).rejects.toThrow();
    await db.execOne("SELECT 1");
    await disposePglite(url);
  });
});

describe("data-modifying CTEs are classified by their most dangerous verb", () => {
  it("finds DELETE/UPDATE hidden in a WITH clause", () => {
    expect(parseStatement("WITH gone AS (DELETE FROM users RETURNING id) SELECT count(*) FROM gone")).toMatchObject({ kind: "delete", hasWhere: false });
    expect(analyzeMigration("WITH gone AS (DELETE FROM users RETURNING id) SELECT count(*) FROM gone;").overallRisk).toBe("critical");
    expect(parseStatement("WITH x AS (UPDATE users SET a = 1 WHERE id = 2 RETURNING *) SELECT * FROM x")).toMatchObject({ kind: "update", hasWhere: true });
    expect(parseStatement("WITH x AS (SELECT 1) SELECT * FROM x")).toMatchObject({ kind: "select" });
    expect(parseStatement("MERGE INTO users u USING src s ON u.id = s.id WHEN MATCHED THEN DELETE")).toMatchObject({ kind: "delete", hasWhere: false });
    expect(parseStatement("MERGE INTO users u USING src s ON u.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a")).toMatchObject({ kind: "update", hasWhere: false });
    expect(analyzeMigration("MERGE INTO users u USING src s ON u.id = s.id WHEN MATCHED THEN DELETE;").overallRisk).toBe("critical");
  });

  it("does not miss statements after SEARCH/CYCLE clauses, and ignores FOR UPDATE / DO UPDATE", () => {
    const sneaky = "WITH RECURSIVE t(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM t WHERE id < 3) SEARCH DEPTH FIRST BY id SET ord DELETE FROM users";
    expect(parseStatement(sneaky)).toMatchObject({ kind: "delete", hasWhere: false });
    expect(analyzeMigration(sneaky + ";").overallRisk).toBe("critical");
    expect(parseStatement("WITH x AS (SELECT * FROM t FOR UPDATE) SELECT * FROM x")).toMatchObject({ kind: "select" });
    expect(parseStatement("WITH x AS (SELECT 1 AS id) INSERT INTO t SELECT id FROM x ON CONFLICT (id) DO UPDATE SET id = 2")).toMatchObject({ kind: "insert" });
  });

  it("evaluates every CTE body and keeps the worst", () => {
    const sql = "WITH a AS (DELETE FROM logs WHERE id = 1 RETURNING id), b AS (DELETE FROM users RETURNING id) SELECT 1";
    expect(parseStatement(sql)).toMatchObject({ kind: "delete", hasWhere: false, table: { name: "users" } });
    expect(analyzeMigration(sql + ";").overallRisk).toBe("critical");
  });
});

describe("file arguments stay inside the project", () => {
  it("rejects traversal and non-SQL files", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "migr8-sec-"));
    const proj = path.join(root, "proj");
    mkdirSync(proj);
    writeFileSync(path.join(proj, "ok.sql"), "SELECT 1");
    writeFileSync(path.join(proj, "secret.env"), "X=1");
    writeFileSync(path.join(root, "outside.sql"), "SELECT 1");
    const cfg = loadConfig(proj);
    expect(projectFile(cfg, "ok.sql", [".sql"])).toMatch(/ok\.sql$/);
    expect(() => projectFile(cfg, "../outside.sql", [".sql"])).toThrow(/inside the project/);
    expect(() => projectFile(cfg, path.join(root, "outside.sql"), [".sql"])).toThrow(/inside the project/);
    expect(() => projectFile(cfg, "secret.env", [".sql"])).toThrow(/expected a \.sql/);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("approval comes from the human via MCP elicitation", () => {
  const URL = "pglite://memory/elicit";
  let dir: string;
  let client: Client;
  let reply: (message: string) => { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
  const seen: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "migr8-elicit-"));
    writeFileSync(path.join(dir, "migr8.config.json"), JSON.stringify({ environments: { local: { url: URL, executeUrl: URL } } }));
    process.env.MIGR8_PROJECT_DIR = dir;
    const db = await openDb(URL);
    await db.exec("CREATE TABLE t (id int PRIMARY KEY, note text); INSERT INTO t VALUES (1, 'a'); ANALYZE;");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "elicit-test", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      const message = String((req.params as { message: string }).message);
      seen.push(message);
      return reply(message);
    });
    await client.connect(b);
  });

  afterAll(async () => {
    await client.close();
    await disposePglite(URL);
    delete process.env.MIGR8_PROJECT_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };

  async function preview(sql: string) {
    const r = await call("migr8_preview_migration", { sql });
    const text = r.content[0].text;
    const planId = /Plan \*\*([a-f0-9]+)\*\*/.exec(text)![1];
    return { text, planId };
  }

  it("never shows the confirmation phrase to the assistant", async () => {
    const { text, planId } = await preview("ALTER TABLE t ADD COLUMN a text;");
    expect(text).not.toContain(`APPLY ${planId}`);
    expect(text).toMatch(/approval dialog/);
  });

  it("ignores a phrase supplied by the assistant and uses the user's answer", async () => {
    const { planId } = await preview("ALTER TABLE t ADD COLUMN b text;");
    reply = () => ({ action: "decline" });
    const declined = await call("migr8_apply_migration", { plan_id: planId, confirmation: `APPLY ${planId} TO local` });
    expect(declined.isError).toBe(true);
    expect(declined.content[0].text).toMatch(/declined/);

    reply = (m) => ({ action: "accept", content: { confirmation: /type exactly: (APPLY \S+ TO \S+)/.exec(m)![1] } });
    const ok = await call("migr8_apply_migration", { plan_id: planId });
    expect(ok.content[0].text).toMatch(/APPLIED/);
    expect(seen.at(-1)).toContain("ALTER TABLE t ADD COLUMN b text;");
  });

  it("shows the full SQL and a per-statement risk list in the dialog", async () => {
    const filler = Array.from({ length: 120 }, (_, i) => `COMMENT ON TABLE t IS 'padding ${i} ${"x".repeat(40)}';`).join("\n");
    const { planId } = await preview(`${filler}\nALTER TABLE t ADD COLUMN hidden_at_the_end text;`);
    reply = () => ({ action: "decline" });
    await call("migr8_apply_migration", { plan_id: planId });
    const msg = seen.at(-1)!;
    expect(msg).toContain("hidden_at_the_end");
    expect(msg).toMatch(/Statements \(121\):/);
    expect(msg).not.toContain("truncated");
  });

  it("never falls back to the assistant's values when the plan is unusable", async () => {
    const { planId } = await preview("ALTER TABLE t ADD COLUMN c text;");
    const before = seen.length;
    // expire the plan on disk
    const f = path.join(dir, ".migr8", "plans", `${planId}.json`);
    const plan = JSON.parse(readFileSync(f, "utf8"));
    plan.expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(f, JSON.stringify(plan));
    const r = await call("migr8_apply_migration", { plan_id: planId, confirmation: `APPLY ${planId} TO local`, acknowledge_risk: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/expired/);
    expect(seen.length).toBe(before); // no dialog for an unusable plan
  });

  it("requires the user (not the assistant) to accept HIGH/CRITICAL risk", async () => {
    const { planId } = await preview("ALTER TABLE t DROP COLUMN note;");
    reply = (m) => ({ action: "accept", content: { confirmation: /type exactly: (APPLY \S+ TO \S+)/.exec(m)![1], acknowledge_risk: false } });
    const r1 = await call("migr8_apply_migration", { plan_id: planId, acknowledge_risk: true });
    expect(r1.content[0].text).toMatch(/CRITICAL risk/);
    // the refusal did not consume the plan; the user now accepts the risk
    reply = (m) => ({ action: "accept", content: { confirmation: /type exactly: (APPLY \S+ TO \S+)/.exec(m)![1], acknowledge_risk: true } });
    const r2 = await call("migr8_apply_migration", { plan_id: planId });
    expect(r2.content[0].text).toMatch(/APPLIED/);
  });
});

describe("read-only environments", () => {
  const URL = "pglite://memory/readonly-env";
  let dir: string;
  let client: Client;
  let dialogs = 0;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "migr8-ro-"));
    writeFileSync(path.join(dir, "migr8.config.json"), JSON.stringify({ environments: { production: { url: URL } } }));
    process.env.MIGR8_PROJECT_DIR = dir;
    const db = await openDb(URL);
    await db.exec("CREATE TABLE t (id int PRIMARY KEY); ANALYZE;");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(a);
    client = new Client({ name: "ro-test", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async () => {
      dialogs++;
      return { action: "decline" };
    });
    await client.connect(b);
  });

  afterAll(async () => {
    await client.close();
    await disposePglite(URL);
    delete process.env.MIGR8_PROJECT_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses without asking the user to approve something that cannot run", async () => {
    const p = (await client.callTool({ name: "migr8_preview_migration", arguments: { sql: "ALTER TABLE t ADD COLUMN a text;" } })) as { content: { text: string }[] };
    const planId = /Plan id for verification: ([a-f0-9]+)/.exec(p.content[0].text)![1];
    const r = (await client.callTool({ name: "migr8_apply_migration", arguments: { plan_id: planId } })) as { content: { text: string }[]; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/no executeUrl/);
    expect(r.content[0].text).not.toContain(`APPLY ${planId}`);
    expect(dialogs).toBe(0);
  });
});
