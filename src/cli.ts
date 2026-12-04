#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { analyzeMigration } from "./analysis/analyzer.js";
import { RISK_ORDER, type RiskLevel } from "./analysis/types.js";
import { loadConfig, resolveEnvironment } from "./config.js";
import { openDb } from "./db/connection.js";
import { summarizeSnapshot } from "./db/introspect.js";
import { renderAnalysis, renderPreview } from "./format.js";
import { detectProject, migrationStatus } from "./migrations/project.js";
import { diffSnapshots, renderDiff } from "./schema/diff.js";
import type { SchemaSnapshot } from "./schema/types.js";
import { VERSION } from "./server.js";
import { previewMigration, snapshotEnvironment } from "./workflow/workflow.js";

const HELP = `migr8 ${VERSION} — know what changes before your database does

Usage:
  migr8 demo [folder]                      Create a demo project with sample dev/production
                                           databases (no Docker needed; default ./migr8-demo)
  migr8 init                               Create migr8.config.json
  migr8 analyze <file.sql...> [--env E] [--fail-on LEVEL] [--json]
                                           Risk-analyse migration files (CI-friendly;
                                           exits 2 when risk >= LEVEL, default critical)
  migr8 preview <file.sql> --env E         Shadow-validate against an environment
  migr8 inspect [--env E] [--json]         Show the schema
  migr8 diff <source> <target>             Schema drift (env names or snapshot .json)
  migr8 status [--env E]                   Pending / applied migrations
  migr8 mcp                                Start the MCP server (stdio)

Environment variables: DATABASE_URL, MIGR8_EXECUTE_URL, MIGR8_PROJECT_DIR, MIGR8_CONFIG
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      if (!args[i].includes("=") && i + 1 < args.length && !args[i + 1].startsWith("--") && !["--json"].includes(args[i])) i++;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

async function loadSide(ref: string): Promise<SchemaSnapshot> {
  const cfg = loadConfig();
  if (ref.endsWith(".json")) return JSON.parse(readFileSync(path.resolve(cfg.projectDir, ref), "utf8")) as SchemaSnapshot;
  return snapshotEnvironment(cfg, resolveEnvironment(cfg, ref));
}

async function main(): Promise<number> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    case "--version":
    case "-v":
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case "mcp":
      await import("./index.js");
      return -1; // keep running
    case "demo": {
      const [folder] = positional(args);
      const { createDemo } = await import("./demo.js");
      const r = await createDemo(folder ?? "migr8-demo", (s) => process.stdout.write(`${s}\n`));
      process.stdout.write(
        `\n✅ Demo project ready: ${r.dir}\n\nNext:\n  cd ${path.relative(process.cwd(), r.dir) || "."}\n  claude            # with the Migr8 plugin installed, or:\n  claude mcp add migr8 -- npx -y migr8-mcp\n\nThen ask Claude: "Which environments does Migr8 see?" — see README.md in the demo folder for more prompts.\n`,
      );
      return 0;
    }
    case "init": {
      const cfg = loadConfig();
      const f = path.join(cfg.projectDir, "migr8.config.json");
      if (existsSync(f)) {
        process.stderr.write(`${f} already exists.\n`);
        return 1;
      }
      const template = {
        $schema: "https://raw.githubusercontent.com/ni8hin/migr8/main/migr8.schema.json",
        environments: {
          dev: { url: "env:DATABASE_URL", executeUrl: "env:DATABASE_URL" },
          staging: { url: "env:STAGING_DATABASE_URL", executeUrl: "env:STAGING_MIGRATE_URL" },
          production: { url: "env:PROD_READONLY_URL", protected: true },
        },
        schemas: ["public"],
        migrations: { tool: "auto" },
        largeTableRows: 100000,
        lockTimeout: "5s",
        statementTimeout: "15min",
      };
      writeFileSync(f, JSON.stringify(template, null, 2) + "\n", "utf8");
      process.stdout.write(`Created ${f}. Connection strings are referenced as env:VAR — keep secrets in .env, not in this file.\n`);
      return 0;
    }
    case "analyze": {
      const files = positional(args);
      if (!files.length) throw new Error("Usage: migr8 analyze <file.sql...>");
      const cfg = loadConfig();
      const envName = flag(args, "--env");
      const snapshot = envName ? await snapshotEnvironment(cfg, resolveEnvironment(cfg, envName)) : undefined;
      const failOn = (flag(args, "--fail-on") ?? "critical") as RiskLevel;
      if (!(failOn in RISK_ORDER)) throw new Error("--fail-on must be low, medium, high or critical");
      let worst: RiskLevel = "low";
      const results = [];
      for (const f of files) {
        const sql = readFileSync(path.resolve(cfg.projectDir, f), "utf8");
        const a = analyzeMigration(sql, { snapshot, largeTableRows: cfg.largeTableRows, targetLabel: envName });
        results.push({ file: f, ...a });
        if (RISK_ORDER[a.overallRisk] > RISK_ORDER[worst]) worst = a.overallRisk;
        if (!args.includes("--json")) process.stdout.write(`\n# ${f}\n\n${renderAnalysis(a)}\n`);
      }
      if (args.includes("--json")) process.stdout.write(JSON.stringify(results, null, 2) + "\n");
      return RISK_ORDER[worst] >= RISK_ORDER[failOn] ? 2 : 0;
    }
    case "preview": {
      const [file] = positional(args);
      if (!file) throw new Error("Usage: migr8 preview <file.sql> --env E");
      const cfg = loadConfig();
      const sql = readFileSync(path.resolve(cfg.projectDir, file), "utf8");
      const r = await previewMigration(cfg, { sql, environment: flag(args, "--env"), name: path.basename(file, ".sql") });
      process.stdout.write(renderPreview(r) + "\n");
      return r.blockers.length ? 2 : 0;
    }
    case "inspect": {
      const cfg = loadConfig();
      const snap = await snapshotEnvironment(cfg, resolveEnvironment(cfg, flag(args, "--env")));
      process.stdout.write((args.includes("--json") ? JSON.stringify(snap, null, 2) : summarizeSnapshot(snap)) + "\n");
      return 0;
    }
    case "diff": {
      const [a, b] = positional(args);
      if (!a || !b) throw new Error("Usage: migr8 diff <source> <target>");
      const d = diffSnapshots(await loadSide(a), await loadSide(b));
      process.stdout.write(renderDiff(d) + "\n");
      return d.identical ? 0 : 3;
    }
    case "status": {
      const cfg = loadConfig();
      const env = resolveEnvironment(cfg, flag(args, "--env"));
      if (!env.readUrl) throw new Error(`No read URL for ${env.name}. ${env.problems.join(" ")}`);
      const db = await openDb(env.readUrl, { ssl: env.ssl });
      try {
        const s = await migrationStatus(db, detectProject(cfg), env.readUrl);
        process.stdout.write(JSON.stringify(s, null, 2) + "\n");
        return s.pending.length || s.failed.length ? 4 : 0;
      } finally {
        await db.close();
      }
    }
    default:
      process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
      return 1;
  }
}

main()
  .then((code) => {
    if (code >= 0) process.exit(code);
  })
  .catch((e) => {
    process.stderr.write(`migr8: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
