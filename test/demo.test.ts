import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, resolveEnvironment } from "../src/config.js";
import { disposePglite } from "../src/db/connection.js";
import { createDemo } from "../src/demo.js";
import { diffSnapshots } from "../src/schema/diff.js";
import { snapshotEnvironment } from "../src/workflow/workflow.js";

describe("migr8 demo", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "migr8-demo-"));
  const dir = path.join(root, "demo");
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await disposePglite(u);
    rmSync(root, { recursive: true, force: true });
  });

  it("creates a dev and a drifted, read-only production database", async () => {
    await createDemo(dir);
    expect(existsSync(path.join(dir, "README.md"))).toBe(true);
    const cfg = loadConfig(dir);
    const dev = resolveEnvironment(cfg, "dev");
    const prod = resolveEnvironment(cfg, "production");
    urls.push(dev.readUrl!, prod.readUrl!);
    expect(dev.executeUrl).toBeTruthy();
    expect(prod.executeUrl).toBeNull();
    expect(prod.protected).toBe(true);

    const a = await snapshotEnvironment(cfg, dev);
    const b = await snapshotEnvironment(cfg, prod);
    const users = b.tables.find((t) => t.name === "users")!;
    expect(users.estimatedRows).toBeGreaterThan(100_000);
    const kinds = diffSnapshots(a, b).items.map((i) => `${i.kind}:${i.object}`);
    expect(kinds).toContain("column_extra:public.users.legacy_score");
    expect(kinds).toContain("index_missing:public.orders.orders_user_id_idx");

    await expect(createDemo(dir)).rejects.toThrow(/already contains migr8.config.json/);
    expect(JSON.parse(readFileSync(path.join(dir, "migr8.config.json"), "utf8")).environments.production.protected).toBe(true);
  }, 120_000);
});
