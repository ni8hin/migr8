import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { analyzeMigration } from "./analysis/analyzer.js";
import { planSafeChange, renderSafePlan, type SafeChangeKind } from "./analysis/safe-plans.js";
import { loadConfig, resolveEnvironment, type LoadedConfig } from "./config.js";
import { openDb, redactUrl } from "./db/connection.js";
import { summarizeSnapshot } from "./db/introspect.js";
import { renderAnalysis, renderPreview, riskBadge } from "./format.js";
import { detectProject, migrationStatus, writeMigration } from "./migrations/project.js";
import { diffSnapshots, renderDiff } from "./schema/diff.js";
import type { SchemaSnapshot } from "./schema/types.js";
import { audit, loadPlan, readAudit, stateDir } from "./workflow/store.js";
import {
  applyMigration,
  planExpired,
  previewMigration,
  sha256,
  snapshotEnvironment,
  verifyMigration,
  type MigrationPlan,
} from "./workflow/workflow.js";

export const VERSION = "0.2.1";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function text(t: string): ToolResult {
  return { content: [{ type: "text", text: t }] };
}

function fail(e: unknown): ToolResult {
  const msg = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text", text: `❌ ${msg}` }], isError: true };
}

async function guarded(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    return fail(e);
  }
}

/**
 * Resolve a user/model-supplied path and make sure it stays inside the project directory
 * (symlinks resolved) and has an allowed extension. Prevents reading arbitrary files.
 */
export function projectFile(cfg: LoadedConfig, file: string, extensions: string[]): string {
  const root = realpathSync(cfg.projectDir);
  const resolved = path.resolve(root, file);
  if (!existsSync(resolved)) throw new Error(`File not found: ${file}`);
  const real = realpathSync(resolved);
  const rel = path.relative(root, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to read ${file}: only files inside the project directory can be used.`);
  }
  if (!extensions.some((e) => real.toLowerCase().endsWith(e))) {
    throw new Error(`Refusing to read ${file}: expected a ${extensions.join(" or ")} file.`);
  }
  return real;
}

function readSqlArg(cfg: LoadedConfig, sql?: string, file?: string): string {
  if (sql && sql.trim()) return sql;
  if (file) return readFileSync(projectFile(cfg, file, [".sql"]), "utf8");
  throw new Error("Provide either `sql` or `file`.");
}

/** A comparison side is an environment name or a path to a saved snapshot JSON. */
async function loadSide(cfg: LoadedConfig, ref: string): Promise<SchemaSnapshot> {
  if (ref.endsWith(".json")) {
    const p = projectFile(cfg, ref, [".json"]);
    const snap = JSON.parse(readFileSync(p, "utf8")) as SchemaSnapshot;
    if (snap.migr8 !== 1 || !Array.isArray(snap.tables)) throw new Error(`${p} is not a Migr8 snapshot.`);
    return snap;
  }
  return snapshotEnvironment(cfg, resolveEnvironment(cfg, ref));
}

const safeKinds = [
  "rename_column",
  "change_column_type",
  "add_not_null",
  "add_index",
  "add_unique",
  "add_foreign_key",
  "drop_column",
  "drop_table",
  "rename_table",
] as const satisfies readonly SafeChangeKind[];

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "migr8", version: VERSION },
    {
      instructions: [
        "Migr8 turns database change requests into validated, reviewable PostgreSQL migrations.",
        "Workflow: (1) migr8_inspect_schema to learn the real schema; (2) write the migration SQL yourself from the user's plain-English request, using exact table/column names and types;",
        "(3) migr8_analyze_migration (offline) or migr8_preview_migration (environment-aware: risk, shadow validation, data checks, rollback);",
        "(4) for high/critical findings, offer the safer alternative (migr8_plan_safe_change for expand/contract);",
        "(5) migr8_write_migration to save it in the project's format (Prisma/Drizzle/Supabase/SQL);",
        "(6) only when the user explicitly approves, migr8_apply_migration with the exact confirmation phrase the user typed; (7) migr8_verify_migration.",
        "Never invent the confirmation phrase or set acknowledge_risk on your own — they must come from the user's own message. A generated rollback is not a data backup.",
      ].join(" "),
    },
  );

  /** True when the connected client can show Migr8's approval dialog directly to the user. */
  const canElicit = () => !!server.server.getClientCapabilities()?.elicitation;

  server.registerTool(
    "migr8_list_environments",
    {
      title: "List environments",
      description:
        "List configured database environments (from migr8.config.json or DATABASE_URL), whether each is reachable for reading and whether execution is allowed. Also reports the detected migration tool (Prisma, Drizzle, Supabase, plain SQL).",
      inputSchema: { check_connection: z.boolean().optional().describe("Try connecting to each read URL (default true).") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ check_connection }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const project = detectProject(cfg);
        const lines = [
          `Project: ${cfg.projectDir}`,
          `Config: ${cfg.configFile ?? "(none — zero-config mode)"}`,
          `Migration tool: ${project.tool} (detected: ${project.detectedTools.join(", ") || "none"}) — migrations dir: ${path.relative(cfg.projectDir, project.dir) || "."}`,
          ...cfg.notes.map((n) => `Note: ${n}`),
          ...project.notes.map((n) => `Note: ${n}`),
          "",
        ];
        for (const name of Object.keys(cfg.environments)) {
          const env = resolveEnvironment(cfg, name);
          let status = env.readUrl ? "configured" : "not configured";
          if (env.readUrl && check_connection !== false) {
            try {
              const db = await openDb(env.readUrl, { ssl: env.ssl, connectTimeoutMs: 8000 });
              const v = await db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
              await db.close();
              status = `✅ reachable (PostgreSQL ${v[0]?.v})`;
            } catch (e) {
              status = `❌ ${(e as Error).message}`;
            }
          }
          const raw = cfg.environments[name];
          const literal = [raw.url, raw.executeUrl].some((u) => u && !u.startsWith("env:") && /:\/\/[^/]*:[^@/]+@/.test(u));
          lines.push(
            `• ${name}${env.protected ? " [protected]" : ""}`,
            `    read:    ${env.readUrl ? redactUrl(env.readUrl) : "—"} — ${status}`,
            `    execute: ${env.executeUrl ? `${redactUrl(env.executeUrl)} (allowed with explicit approval)` : "— (read-only: Migr8 will not execute here)"}`,
            `    schemas: ${env.schemas.join(", ")}`,
            ...env.problems.map((p) => `    ⚠️ ${p}`),
            ...(literal ? ["    ⚠️ A password is written directly in the config file; prefer \"env:VAR\" references."] : []),
          );
        }
        return text(lines.join("\n"));
      }),
  );

  server.registerTool(
    "migr8_inspect_schema",
    {
      title: "Inspect database schema",
      description:
        "Read the live schema of an environment (read-only transaction): tables with estimated row counts and sizes, columns, types, nullability, defaults, constraints, foreign keys, indexes, enums, views, extensions. Use this before writing any migration.",
      inputSchema: {
        environment: z.string().optional().describe("Environment name. Optional when only one is configured."),
        tables: z.array(z.string()).optional().describe("Limit output to these tables (name or schema.name)."),
        format: z.enum(["summary", "json"]).optional().describe("summary (default, compact text) or json (full snapshot)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ environment, tables, format }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const env = resolveEnvironment(cfg, environment);
        const snap = await snapshotEnvironment(cfg, env);
        if (format === "json") {
          const filtered = tables?.length
            ? { ...snap, tables: snap.tables.filter((t) => tables.includes(t.name) || tables.includes(`${t.schema}.${t.name}`)) }
            : snap;
          return text(JSON.stringify(filtered, null, 2));
        }
        return text(summarizeSnapshot(snap, tables));
      }),
  );

  server.registerTool(
    "migr8_save_snapshot",
    {
      title: "Save schema snapshot",
      description:
        "Read the live schema of an environment (read-only transaction) and write a snapshot JSON file to .migr8/snapshots/ for later drift comparison with migr8_compare_schemas.",
      inputSchema: {
        environment: z.string().optional().describe("Environment name. Optional when only one is configured."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ environment }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const env = resolveEnvironment(cfg, environment);
        const snap = await snapshotEnvironment(cfg, env);
        const dir = path.join(stateDir(cfg), "snapshots");
        mkdirSync(dir, { recursive: true });
        const f = path.join(dir, `${env.name}-${snap.takenAt.replace(/[:.]/g, "-")}.json`);
        writeFileSync(f, JSON.stringify(snap, null, 2), "utf8");
        const rel = path.relative(cfg.projectDir, f);
        return text(`Saved snapshot of ${env.name} (${snap.tables.length} tables) to ${rel}`);
      }),
  );

  server.registerTool(
    "migr8_migration_status",
    {
      title: "Migration status",
      description:
        "Compare local migration files (Prisma, Drizzle, Supabase) with the migration history table in an environment: applied, pending, failed, applied-but-missing-locally, and files modified after being applied.",
      inputSchema: { environment: z.string().optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ environment }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const env = resolveEnvironment(cfg, environment);
        if (!env.readUrl) throw new Error(`Environment ${env.name} has no read URL. ${env.problems.join(" ")}`);
        const project = detectProject(cfg);
        const db = await openDb(env.readUrl, { ssl: env.ssl });
        try {
          const s = await migrationStatus(db, project, env.readUrl);
          const lines = [
            `Environment: ${env.name} — tool: ${s.tool} — dir: ${path.relative(cfg.projectDir, s.dir) || "."}`,
            `History table: ${s.historyTable ?? "n/a"} (${s.historyFound ? "found" : "not found"})`,
            `Local migrations: ${s.local} — applied: ${s.applied.filter((a) => !a.failed).length} — last applied: ${s.lastApplied ?? "none"}`,
            `Pending (${s.pending.length}): ${s.pending.join(", ") || "none"}`,
          ];
          if (s.failed.length) lines.push(`❌ Failed (${s.failed.length}): ${s.failed.join(", ")} — resolve before applying anything else.`);
          if (s.unknownApplied.length) lines.push(`⚠️ Applied in the database but missing locally (${s.unknownApplied.length}): ${s.unknownApplied.join(", ")}`);
          if (s.modifiedAfterApply.length) lines.push(`⚠️ Modified after being applied (${s.modifiedAfterApply.length}): ${s.modifiedAfterApply.join(", ")}`);
          for (const n of s.notes) lines.push(`Note: ${n}`);
          return text(lines.join("\n"));
        } finally {
          await db.close();
        }
      }),
  );

  server.registerTool(
    "migr8_compare_schemas",
    {
      title: "Detect schema drift",
      description:
        "Compare two schemas and report drift: missing/extra tables and columns, type/nullability/default differences, constraint and index differences (including INVALID indexes), enums and extensions. Each side is an environment name (e.g. dev, staging, production) or a saved snapshot .json path. Source is treated as the expected state.",
      inputSchema: {
        source: z.string().describe("Expected state: environment name or snapshot .json path."),
        target: z.string().describe("Environment (or snapshot) to check against the source."),
        tables: z.array(z.string()).optional().describe("Restrict to these tables."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ source, target, tables }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const [a, b] = await Promise.all([loadSide(cfg, source), loadSide(cfg, target)]);
        const d = diffSnapshots(a, b, { tables });
        return text(renderDiff(d) + (d.identical ? "" : `\n\nSummary: ${JSON.stringify(d.summary)}`));
      }),
  );

  server.registerTool(
    "migr8_analyze_migration",
    {
      title: "Analyze migration risk",
      description:
        "Static safety analysis of PostgreSQL migration SQL: per-statement risk (low/medium/high/critical), locks taken, data loss, changes that break running app versions, statements that will fail, safer alternatives, and a generated rollback. With `environment`, the analysis uses the live schema (table sizes, existing objects). Runs nothing against the database except reading the schema.",
      inputSchema: {
        sql: z.string().optional().describe("Migration SQL."),
        file: z.string().optional().describe("Path to a .sql file (relative to the project)."),
        environment: z.string().optional().describe("Optional: environment whose schema to analyse against."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ sql, file, environment }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const script = readSqlArg(cfg, sql, file);
        let snapshot: SchemaSnapshot | undefined;
        if (environment) snapshot = await snapshotEnvironment(cfg, resolveEnvironment(cfg, environment));
        const a = analyzeMigration(script, { snapshot, largeTableRows: cfg.largeTableRows, targetLabel: environment });
        return text(renderAnalysis(a));
      }),
  );

  server.registerTool(
    "migr8_plan_safe_change",
    {
      title: "Plan a zero-downtime change",
      description:
        "Generate a phased expand/contract plan for changes that are dangerous to do in one step: rename_column, change_column_type, add_not_null, add_index, add_unique, add_foreign_key, drop_column, drop_table, rename_table. Each phase has SQL, rollback and deploy steps. Uses the live schema when an environment is given.",
      inputSchema: {
        kind: z.enum(safeKinds),
        table: z.string(),
        schema: z.string().optional(),
        column: z.string().optional(),
        new_name: z.string().optional().describe("rename_column / rename_table: the new name."),
        new_type: z.string().optional().describe("change_column_type: the new SQL type."),
        using: z.string().optional().describe("change_column_type: conversion expression using the old column name."),
        columns: z.array(z.string()).optional().describe("add_index / add_unique: column list."),
        index_name: z.string().optional(),
        references_table: z.string().optional(),
        references_column: z.string().optional(),
        on_delete: z.string().optional().describe("e.g. CASCADE, SET NULL, RESTRICT"),
        backfill_value: z.string().optional().describe("add_not_null: SQL expression used to fill NULLs."),
        batch_size: z.number().int().positive().optional(),
        environment: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (a) =>
      guarded(async () => {
        const cfg = loadConfig();
        let snapshot: SchemaSnapshot | undefined;
        if (a.environment) snapshot = await snapshotEnvironment(cfg, resolveEnvironment(cfg, a.environment));
        const plan = planSafeChange(
          {
            kind: a.kind,
            table: a.table,
            schema: a.schema,
            column: a.column,
            newName: a.new_name,
            newType: a.new_type,
            using: a.using,
            columns: a.columns,
            indexName: a.index_name,
            referencesTable: a.references_table,
            referencesColumn: a.references_column,
            onDelete: a.on_delete,
            backfillValue: a.backfill_value,
            batchSize: a.batch_size,
          },
          snapshot,
        );
        return text(renderSafePlan(plan));
      }),
  );

  server.registerTool(
    "migr8_preview_migration",
    {
      title: "Preview migration (validate + plan)",
      description:
        "Full pre-flight for a migration against an environment, without changing it: inspects the live schema, runs risk analysis, executes the SQL in a disposable shadow PostgreSQL rebuilt from the live structure (catches real errors), runs read-only data checks (NULLs before SET NOT NULL, duplicates before UNIQUE, orphans before FOREIGN KEY), shows resulting schema changes and rollback. Returns a plan id and the confirmation phrase required to apply it.",
      inputSchema: {
        environment: z.string().optional(),
        sql: z.string().optional(),
        file: z.string().optional().describe("Path to a .sql file (relative to the project)."),
        name: z.string().optional().describe("Short migration name, e.g. add_profile_image_to_users."),
        run_data_checks: z.boolean().optional().describe("Run read-only data checks (default true)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ environment, sql, file, name, run_data_checks }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const script = readSqlArg(cfg, sql, file);
        const report = await previewMigration(cfg, { sql: script, environment, name, runDataChecks: run_data_checks });
        return text(renderPreview(report, { userApprovalDialog: canElicit() }));
      }),
  );

  server.registerTool(
    "migr8_write_migration",
    {
      title: "Write migration file",
      description:
        "Save migration SQL as a new file in the project's native format: Prisma (prisma/migrations/<ts>_<name>/migration.sql), Drizzle (<out>/<idx>_<name>.sql + journal), Supabase (supabase/migrations/<ts>_<name>.sql) or plain SQL (migrations/<ts>_<name>.sql + .down.sql). The rollback is saved alongside (or in .migr8/rollbacks). Never overwrites files. Does not touch any database.",
      inputSchema: {
        name: z.string().describe("Short descriptive name, e.g. add_profile_image_to_users."),
        sql: z.string().optional(),
        file: z.string().optional(),
        rollback_sql: z.string().optional().describe("Custom rollback; generated automatically when omitted."),
        environment: z.string().optional().describe("Environment whose schema makes the generated rollback more complete."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ name, sql, file, rollback_sql, environment }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const script = readSqlArg(cfg, sql, file);
        let snapshot: SchemaSnapshot | undefined;
        if (environment) snapshot = await snapshotEnvironment(cfg, resolveEnvironment(cfg, environment));
        const a = analyzeMigration(script, { snapshot, largeTableRows: cfg.largeTableRows });
        const project = detectProject(cfg);
        const rollback = rollback_sql ?? (a.rollback.sql.length ? a.rollback.sql.join("\n") : undefined);
        const w = writeMigration(cfg, project, { name, sql: script, rollbackSql: rollback, risk: a.overallRisk });
        audit(cfg, { action: "write_migration", outcome: "ok", risk: a.overallRisk, sqlHash: sha256(script), files: w.files.map((f) => path.relative(cfg.projectDir, f)) });
        const rel = (f: string) => path.relative(cfg.projectDir, f);
        return text(
          [
            `✅ Wrote ${w.tool} migration ${w.name} (risk ${riskBadge(a.overallRisk)})`,
            ...w.files.map((f) => `- ${rel(f)}`),
            w.rollbackFile ? `- rollback: ${rel(w.rollbackFile)} (${a.rollback.reversibility})` : "- no rollback generated",
            "",
            ...w.nextSteps.map((s) => `Next: ${s}`),
          ].join("\n"),
        );
      }),
  );

  server.registerTool(
    "migr8_apply_migration",
    {
      title: "Apply a previewed migration (requires explicit user approval)",
      description:
        "Execute a migration previously validated with migr8_preview_migration, using the environment's separate execution connection. When the client supports MCP elicitation (e.g. Claude Code), Migr8 asks the user directly to type the confirmation phrase and accept the risks; the assistant never sees or supplies them. Otherwise the exact confirmation phrase typed by the user is required (never fill it in yourself), plus acknowledge_risk=true for HIGH/CRITICAL plans, which only the user may grant. Refuses if the schema changed since the preview, the plan expired, or it has blockers. Uses lock_timeout, runs in a single transaction when possible, verifies the result and writes an audit log entry.",
      inputSchema: {
        plan_id: z.string(),
        confirmation: z
          .string()
          .optional()
          .describe("Only for clients without elicitation: the exact phrase the user typed, e.g. APPLY 1a2b3c4d5e6f TO staging. Ignored when Migr8 can ask the user directly."),
        acknowledge_risk: z.boolean().optional().describe("Only for clients without elicitation: true only if the user explicitly accepted the HIGH/CRITICAL risks."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan_id, confirmation, acknowledge_risk }) =>
      guarded(async () => {
        const cfg = loadConfig();
        let userConfirmation = confirmation ?? "";
        let userAck = acknowledge_risk;
        const plan = loadPlan<MigrationPlan>(cfg, plan_id);
        const humanDialog = canElicit();
        if (humanDialog) {
          // The client can ask the human directly: the assistant's own values are NEVER used,
          // whatever state the plan is in. Only the dialog below can supply them.
          userConfirmation = "";
          userAck = false;
        }
        // Don't ask the user to approve something that would be refused anyway (e.g. a read-only environment).
        let canExecute = false;
        try {
          canExecute = !!plan && !!resolveEnvironment(cfg, plan.environment).executeUrl;
        } catch {
          canExecute = false;
        }
        const usable = !!plan && canExecute && plan.status === "previewed" && plan.blockers.length === 0 && !planExpired(plan);
        if (plan && usable && humanDialog) {
          const risky = plan.overallRisk === "high" || plan.overallRisk === "critical";
          // Show every statement in full plus a per-statement risk list; nothing is cut off.
          const a = analyzeMigration(plan.sql, { snapshot: plan.liveBefore, largeTableRows: cfg.largeTableRows });
          const perStatement = a.statements
            .filter((s) => !a.strippedStatements.includes(s.index))
            .map((s) => {
              const serious = s.findings.filter((f) => f.risk === "high" || f.risk === "critical").map((f) => f.title);
              return `#${s.index + 1} ${s.risk.toUpperCase()} — ${s.kind}${serious.length ? `: ${serious.join("; ")}` : ""}`;
            });
          const res = await server.server.elicitInput({
            mode: "form",
            message: [
              `Migr8: apply plan ${plan.id} to "${plan.environment}"${plan.protected ? " (PROTECTED)" : ""}?`,
              `Risk: ${plan.overallRisk.toUpperCase()}. ${plan.summary}`,
              "",
              `Statements (${perStatement.length}):`,
              ...perStatement,
              "",
              "Full SQL:",
              plan.sql.trim(),
              "",
              `To approve, type exactly: ${plan.confirmationPhrase}`,
            ].join("\n"),
            requestedSchema: {
              type: "object",
              properties: {
                confirmation: { type: "string", title: "Confirmation phrase", description: `Type: ${plan.confirmationPhrase}` },
                ...(risky
                  ? {
                      acknowledge_risk: {
                        type: "boolean",
                        title: `I understand this is a ${plan.overallRisk.toUpperCase()} risk migration and accept the consequences`,
                        default: false,
                      },
                    }
                  : {}),
              },
              required: ["confirmation"],
            },
          } as Parameters<typeof server.server.elicitInput>[0]);
          if (res.action !== "accept") {
            audit(cfg, { action: "refused", environment: plan.environment, planId: plan.id, risk: plan.overallRisk, outcome: "refused", message: `User ${res.action === "decline" ? "declined" : "cancelled"} the approval request.` });
            return { content: [{ type: "text", text: `⛔ REFUSED: the user ${res.action === "decline" ? "declined" : "cancelled"} the approval. Nothing was changed.` }], isError: true };
          }
          userConfirmation = String(res.content?.confirmation ?? "");
          userAck = res.content?.acknowledge_risk === true;
        }
        const r = await applyMigration(cfg, { planId: plan_id, confirmation: userConfirmation, acknowledgeRisk: userAck });
        const icon = r.status === "applied" ? "✅" : r.status === "refused" ? "⛔" : r.status === "partial" ? "⚠️" : "❌";
        const lines = [`${icon} ${r.status.toUpperCase()}: ${r.message}`];
        if (r.durationMs) lines.push(`Duration: ${r.durationMs} ms`);
        if (r.verification) {
          lines.push("", `Verification: ${r.verification.ok ? "✅" : "⚠️"} ${r.verification.message}`);
          for (const m of r.verification.missing) lines.push(`- missing: ${m}`);
          for (const u of r.verification.unexpected) lines.push(`- unexpected: ${u}`);
        }
        for (const f of r.followUp) lines.push(`Next: ${f}`);
        return { content: [{ type: "text", text: lines.join("\n") }], isError: !r.ok };
      }),
  );

  server.registerTool(
    "migr8_verify_migration",
    {
      title: "Verify migration result",
      description:
        "Check that an environment now contains exactly the schema changes predicted by a preview plan (useful after applying with Migr8, Prisma, Drizzle or the Supabase CLI). Reports missing and unexpected changes.",
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ plan_id }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const v = await verifyMigration(cfg, plan_id);
        const lines = [`${v.ok ? "✅" : "⚠️"} ${v.message}`];
        for (const m of v.missing) lines.push(`- missing: ${m}`);
        for (const u of v.unexpected) lines.push(`- unexpected: ${u}`);
        return text(lines.join("\n"));
      }),
  );

  server.registerTool(
    "migr8_get_plan",
    {
      title: "Get plan",
      description: "Show a stored preview plan: SQL, risk, blockers, status, expected changes and rollback script.",
      inputSchema: { plan_id: z.string() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ plan_id }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const p = loadPlan<MigrationPlan>(cfg, plan_id);
        if (!p) throw new Error(`Plan ${plan_id} not found.`);
        return text(
          [
            `Plan ${p.id} — ${p.environment}${p.protected ? " [protected]" : ""} — ${p.status} — risk ${riskBadge(p.overallRisk)}`,
            `Created ${p.createdAt}, expires ${p.expiresAt}${p.appliedAt ? `, applied ${p.appliedAt}` : ""}`,
            p.applyMessage ? `Result: ${p.applyMessage}` : "",
            p.blockers.length ? `Blockers:\n- ${p.blockers.join("\n- ")}` : "Blockers: none",
            "",
            "SQL:",
            "```sql",
            p.sql.trim(),
            "```",
            "Expected changes:",
            ...(p.expectedChanges.length ? p.expectedChanges.map((c) => `- ${c.detail}`) : ["- none"]),
            "",
            "Rollback:",
            "```sql",
            p.rollbackSql.join("\n") || "-- none generated",
            "```",
          ]
            .filter((l) => l !== "")
            .join("\n"),
        );
      }),
  );

  server.registerTool(
    "migr8_audit_log",
    {
      title: "Audit log",
      description: "Show recent Migr8 actions (previews, applies, refusals, verifications, written files) from .migr8/audit.jsonl.",
      inputSchema: { limit: z.number().int().positive().max(500).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit }) =>
      guarded(async () => {
        const cfg = loadConfig();
        const entries = readAudit(cfg, limit ?? 20);
        if (!entries.length) return text("Audit log is empty.");
        return text(
          entries
            .map(
              (e) =>
                `${e.ts} ${e.action.toUpperCase()} ${e.outcome}${e.environment ? ` env=${e.environment}` : ""}${e.planId ? ` plan=${e.planId}` : ""}${e.risk ? ` risk=${e.risk}` : ""}${e.statementsApplied !== undefined ? ` statements=${e.statementsApplied}` : ""} by ${e.user}${e.message ? `\n    ${e.message}` : ""}${e.files ? `\n    files: ${e.files.join(", ")}` : ""}`,
            )
            .join("\n"),
        );
      }),
  );

  server.registerPrompt(
    "safe-migration",
    {
      title: "Safe migration from plain English",
      description: "Turn a plain-English database change into a validated, reviewable migration using the Migr8 workflow.",
      argsSchema: {
        request: z.string().describe("What should change, e.g. 'add a nullable profile_image column to users and index created_at'"),
        environment: z.string().optional(),
      },
    },
    ({ request, environment }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Use Migr8 to make this database change safely: "${request}"${environment ? ` (target environment: ${environment})` : ""}.

1. Call migr8_inspect_schema${environment ? ` with environment "${environment}"` : ""} for the affected tables.
2. Write PostgreSQL migration SQL using the exact names and types from the schema. Name indexes and constraints explicitly.
3. Call migr8_preview_migration (or migr8_analyze_migration if no environment is reachable). Explain the risk level, locks, data loss, app compatibility and rollback in plain language.
4. If anything is HIGH or CRITICAL, propose the safer alternative (migr8_plan_safe_change, e.g. expand/contract for renames).
5. Ask me before writing files; then use migr8_write_migration.
6. Never apply anything unless I reply with the exact confirmation phrase.`,
          },
        },
      ],
    }),
  );

  return server;
}
