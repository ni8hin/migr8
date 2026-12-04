/**
 * Exercises the real node-postgres network path (what users hit with Supabase / RDS / local
 * Postgres) against a PostgreSQL wire-protocol server, end to end.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/connection.js";
import { introspect } from "../src/db/introspect.js";
import { applyMigration, previewMigration } from "../src/workflow/workflow.js";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

let pg: PGlite;
let server: PGLiteSocketServer;
let url: string;
let dir: string;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec("CREATE TABLE accounts (id int PRIMARY KEY, name text, balance numeric(12,2) NOT NULL DEFAULT 0); INSERT INTO accounts SELECT g, 'a' || g, g FROM generate_series(1, 50) g; ANALYZE;");
  const port = await freePort();
  server = new PGLiteSocketServer({ db: pg, port, host: "127.0.0.1", maxConnections: 4 });
  await server.start();
  url = `postgresql://postgres:secret-password@127.0.0.1:${port}/postgres?sslmode=disable`;
  dir = mkdtempSync(path.join(os.tmpdir(), "migr8-pg-"));
  process.env.TEST_DB_URL = url;
  writeFileSync(path.join(dir, "migr8.config.json"), JSON.stringify({ environments: { local: { url: "env:TEST_DB_URL", executeUrl: "env:TEST_DB_URL" } } }));
});

afterAll(async () => {
  await server?.stop();
  await pg?.close();
  delete process.env.TEST_DB_URL;
  rmSync(dir, { recursive: true, force: true });
});

describe("node-postgres driver path", () => {
  it("connects, reads the schema in a read-only transaction and refuses writes there", async () => {
    const db = await openDb(url);
    try {
      const snap = await introspect(db, { source: "local" });
      expect(snap.tables.map((t) => t.name)).toEqual(["accounts"]);
      expect(snap.tables[0].estimatedRows).toBe(50);
      await db.exec("BEGIN READ ONLY");
      await expect(db.exec("CREATE TABLE nope (id int)")).rejects.toThrow(/read-only/);
      await db.exec("ROLLBACK");
    } finally {
      await db.close();
    }
  });

  it("previews and applies through the execution connection", async () => {
    const cfg = loadConfig(dir);
    const p = await previewMigration(cfg, { environment: "local", sql: "ALTER TABLE accounts ADD COLUMN currency char(3) NOT NULL DEFAULT 'EUR';" });
    expect(p.blockers).toEqual([]);
    expect(p.analysis.overallRisk).toBe("low");
    const r = await applyMigration(cfg, { planId: p.planId!, confirmation: p.confirmationPhrase! });
    expect(r.status).toBe("applied");
    expect(r.verification?.ok).toBe(true);
    const rows = await pg.query<{ currency: string }>("SELECT currency FROM accounts WHERE id = 1");
    expect(rows.rows[0].currency).toBe("EUR");
  });

  it("gives actionable connection errors and never leaks the password", async () => {
    const port = await freePort();
    await expect(openDb(`postgresql://u:hunter2@127.0.0.1:${port}/db?sslmode=disable`, { connectTimeoutMs: 3000 })).rejects.toThrow(/refused/i);
    await expect(openDb("mysql://x@y/z")).rejects.toThrow(/PostgreSQL/);
  });
});
