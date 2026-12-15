import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { disposePglite, openDb } from "../src/db/connection.js";

const URL = "pglite://memory/mcp-test";
let dir: string;
let client: Client;

type TextResult = { content: { type: string; text: string }[]; isError?: boolean };
const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as TextResult;
const textOf = (r: TextResult) => r.content.map((c) => c.text).join("\n");

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "migr8-mcp-"));
  writeFileSync(path.join(dir, "migr8.config.json"), JSON.stringify({ environments: { local: { url: URL, executeUrl: URL } } }));
  process.env.MIGR8_PROJECT_DIR = dir;
  const db = await openDb(URL);
  await db.exec("CREATE TABLE users (id bigint PRIMARY KEY, full_name text, created_at timestamptz DEFAULT now()); INSERT INTO users (id, full_name) VALUES (1, 'Ada'), (2, 'Linus'); ANALYZE;");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
});

afterAll(async () => {
  await client.close();
  await disposePglite(URL);
  delete process.env.MIGR8_PROJECT_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("MCP server", () => {
  it("exposes the full tool set with safety annotations", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "migr8_analyze_migration",
        "migr8_apply_migration",
        "migr8_audit_log",
        "migr8_compare_schemas",
        "migr8_get_plan",
        "migr8_inspect_schema",
        "migr8_list_environments",
        "migr8_migration_status",
        "migr8_plan_safe_change",
        "migr8_preview_migration",
        "migr8_save_snapshot",
        "migr8_verify_migration",
        "migr8_write_migration",
      ].sort(),
    );
    for (const t of tools) {
      expect(typeof t.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof t.annotations?.destructiveHint).toBe("boolean");
      expect(typeof t.annotations?.idempotentHint).toBe("boolean");
      expect(typeof t.annotations?.openWorldHint).toBe("boolean");
    }
    const apply = tools.find((t) => t.name === "migr8_apply_migration")!;
    expect(apply.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "migr8_inspect_schema")!.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "migr8_save_snapshot")!.annotations?.readOnlyHint).toBe(false);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("safe-migration");
  });

  it("runs the complete plain-English workflow: inspect → analyze → plan → preview → write → apply → verify", async () => {
    expect(textOf(await call("migr8_list_environments"))).toMatch(/local.*\n.*reachable/);
    expect(textOf(await call("migr8_inspect_schema", {}))).toMatch(/TABLE public\.users \(~2 rows/);
    expect(textOf(await call("migr8_save_snapshot", {}))).toMatch(/Saved snapshot of local/);

    const analysis = textOf(await call("migr8_analyze_migration", { sql: "ALTER TABLE users RENAME COLUMN full_name TO display_name;", environment: "local" }));
    expect(analysis).toMatch(/HIGH/);
    expect(analysis).toMatch(/expand\/contract/i);

    const plan = textOf(await call("migr8_plan_safe_change", { kind: "rename_column", table: "users", column: "full_name", new_name: "display_name", environment: "local" }));
    expect(plan).toMatch(/ADD COLUMN IF NOT EXISTS display_name text/);

    const sql = "ALTER TABLE users ADD COLUMN profile_image text;\nCREATE INDEX users_created_at_idx ON users (created_at);";
    const preview = textOf(await call("migr8_preview_migration", { sql, name: "add_profile_image" }));
    expect(preview).toMatch(/All 2 statement\(s\) executed successfully/);
    const phrase = /`(APPLY [a-f0-9]+ TO local)`/.exec(preview)![1];
    const planId = /APPLY ([a-f0-9]+) TO/.exec(phrase)![1];

    const written = textOf(await call("migr8_write_migration", { name: "add_profile_image", sql }));
    expect(written).toMatch(/Wrote sql migration/);

    const refused = await call("migr8_apply_migration", { plan_id: planId, confirmation: "ok" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/REFUSED/);

    const applied = await call("migr8_apply_migration", { plan_id: planId, confirmation: phrase });
    expect(textOf(applied)).toMatch(/APPLIED/);
    expect(textOf(applied)).toMatch(/Verified/);

    expect(textOf(await call("migr8_verify_migration", { plan_id: planId }))).toMatch(/Verified/);
    expect(textOf(await call("migr8_get_plan", { plan_id: planId }))).toMatch(/applied/);
    expect(textOf(await call("migr8_audit_log", {}))).toMatch(/APPLY ok/);
  });

  it("returns friendly errors instead of crashing", async () => {
    const r = await call("migr8_inspect_schema", { environment: "nope" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Unknown environment "nope"/);
    const r2 = await call("migr8_analyze_migration", {});
    expect(textOf(r2)).toMatch(/Provide either/);
  });
});
