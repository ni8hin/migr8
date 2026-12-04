import { createHash, randomBytes } from "node:crypto";
import { parseDuration, resolveEnvironment, type LoadedConfig, type ResolvedEnvironment } from "../config.js";
import { openDb, withReadOnly, type Db } from "../db/connection.js";
import { introspect } from "../db/introspect.js";
import { analyzeMigration } from "../analysis/analyzer.js";
import type { AnalysisResult, DataCheck, RiskLevel } from "../analysis/types.js";
import { diffSnapshots, type DriftItem } from "../schema/diff.js";
import type { SchemaSnapshot } from "../schema/types.js";
import { describeChanges, runShadow, type ShadowResult } from "../shadow/shadow.js";
import { splitStatements } from "../sql/splitter.js";
import { parseStatement } from "../sql/parse.js";
import { audit, loadPlan, savePlan } from "./store.js";

export const PLAN_TTL_MS = 24 * 60 * 60 * 1000;

/** Single source of truth for plan expiry (used by the apply gate and the approval dialog). */
export function planExpired(plan: { expiresAt: string }, now = Date.now()): boolean {
  const t = Date.parse(plan.expiresAt);
  return !Number.isFinite(t) || t <= now;
}

export interface MigrationPlan {
  id: string;
  createdAt: string;
  expiresAt: string;
  environment: string;
  protected: boolean;
  name: string | null;
  sql: string;
  sqlHash: string;
  overallRisk: RiskLevel;
  summary: string;
  blockers: string[];
  executable: boolean;
  confirmationPhrase: string;
  fingerprint: string;
  shadowOk: boolean;
  shadowInconclusive: boolean;
  expectedChanges: DriftItem[];
  rollbackSql: string[];
  liveBefore: SchemaSnapshot;
  status: "previewed" | "applied" | "failed" | "partial";
  appliedAt?: string;
  applyMessage?: string;
  statementsApplied?: number;
}

export interface PreviewReport {
  planId: string | null;
  environment: string | null;
  analysis: AnalysisResult;
  shadow: Omit<ShadowResult, "before" | "after" | "changes"> & { changes: string[] } | null;
  dataChecks: DataCheck[];
  blockers: string[];
  executable: boolean;
  /** Why the migration cannot be executed from Migr8 even if approved. */
  executionNote: string | null;
  confirmationPhrase: string | null;
  expiresAt: string | null;
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Hash of the structural parts of a snapshot (ignores row estimates and sizes). */
export function fingerprint(s: SchemaSnapshot): string {
  const norm = {
    tables: s.tables
      .map((t) => ({
        k: `${t.schema}.${t.name}`,
        c: t.columns.map((c) => [c.name, c.type, c.nullable, c.default, c.identity, c.generated]),
        k2: t.constraints.map((c) => [c.name, c.definition, c.validated]).sort(),
        i: t.indexes.map((i) => [i.name, i.definition, i.valid]).sort(),
      }))
      .sort((a, b) => a.k.localeCompare(b.k)),
    enums: s.enums.map((e) => [e.schema, e.name, e.values]),
  };
  return sha256(JSON.stringify(norm));
}

export async function snapshotEnvironment(cfg: LoadedConfig, env: ResolvedEnvironment): Promise<SchemaSnapshot> {
  if (!env.readUrl) {
    throw new Error(
      `Environment "${env.name}" has no usable read connection. ${env.problems.join(" ")} Configure "url" in migr8.config.json (e.g. "env:DATABASE_URL").`,
    );
  }
  const db = await openDb(env.readUrl, { ssl: env.ssl });
  try {
    return await introspect(db, { schemas: env.schemas, source: env.name });
  } finally {
    await db.close();
  }
}

async function runDataChecks(db: Db, checks: DataCheck[], timeoutMs: number): Promise<DataCheck[]> {
  const out: DataCheck[] = [];
  for (const c of checks) {
    try {
      const rows = await withReadOnly(db, (ro) => ro.query<{ n: string | number }>(c.query), timeoutMs);
      const n = Number(rows[0]?.n ?? 0);
      out.push({ ...c, result: n, failed: n > 0, message: n > 0 ? `${n} row(s) would make this statement fail.` : "OK" });
    } catch (e) {
      out.push({ ...c, message: `Check not completed: ${(e as Error).message}` });
    }
  }
  return out;
}

export interface PreviewArgs {
  sql: string;
  environment?: string;
  name?: string;
  runDataChecks?: boolean;
}

export async function previewMigration(cfg: LoadedConfig, args: PreviewArgs): Promise<PreviewReport> {
  const started = Date.now();
  const env = resolveEnvironment(cfg, args.environment);
  const live = await snapshotEnvironment(cfg, env);
  const analysis = analyzeMigration(args.sql, { snapshot: live, largeTableRows: cfg.largeTableRows, targetLabel: env.name });
  const shadow = await runShadow(live, args.sql);

  let dataChecks: DataCheck[] = analysis.dataChecks;
  if ((args.runDataChecks ?? true) && cfg.dataCheckMaxRows > 0 && dataChecks.length) {
    const db = await openDb(env.readUrl!, { ssl: env.ssl });
    try {
      dataChecks = await runDataChecks(db, dataChecks, 10_000);
    } finally {
      await db.close();
    }
  }

  const blockers: string[] = [];
  if (shadow.error && !shadow.error.inconclusive) {
    blockers.push(
      shadow.error.statement >= 0
        ? `Statement #${shadow.error.statement + 1} (line ${shadow.error.line}) fails in the shadow database: ${shadow.error.message}`
        : shadow.error.message,
    );
  }
  const shadowInconclusive = !!shadow.error?.inconclusive;
  if (!shadow.ok && shadowInconclusive) {
    // fall back on static existence checks
    for (const f of analysis.findings.filter((f) => f.willFail)) blockers.push(`Statement #${f.statement + 1}: ${f.title} — ${f.why}`);
  }
  for (const d of dataChecks.filter((d) => d.failed)) blockers.push(`Statement #${d.statement + 1}: ${d.description}: ${d.result} offending row(s).`);
  if (analysis.statementCount === 0) blockers.push("The migration has no executable statements.");

  const executable = blockers.length === 0 && !!env.executeUrl;
  const executionNote = !env.executeUrl
    ? `Environment "${env.name}" has no execution connection (executeUrl), so Migr8 will not run it. Apply it with your migration tool, then call migr8_verify_migration with this plan id.`
    : blockers.length
      ? "Fix the blockers and preview again before applying."
      : null;

  const id = randomBytes(6).toString("hex");
  const phrase = `APPLY ${id} TO ${env.name}`;
  const now = Date.now();
  const plan: MigrationPlan = {
    id,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
    environment: env.name,
    protected: env.protected,
    name: args.name ?? null,
    sql: args.sql,
    sqlHash: sha256(args.sql),
    overallRisk: analysis.overallRisk,
    summary: analysis.summary,
    blockers,
    executable,
    confirmationPhrase: phrase,
    fingerprint: fingerprint(live),
    shadowOk: shadow.ok,
    shadowInconclusive,
    expectedChanges: shadow.changes?.items ?? [],
    rollbackSql: analysis.rollback.sql,
    liveBefore: live,
    status: "previewed",
  };
  savePlan(cfg, plan);
  audit(cfg, {
    action: "preview",
    environment: env.name,
    planId: id,
    sqlHash: plan.sqlHash,
    risk: analysis.overallRisk,
    outcome: blockers.length ? "failed" : "ok",
    message: blockers.length ? blockers.join(" | ") : undefined,
    durationMs: Date.now() - started,
  });

  const { before: _b, after: _a, changes, ...shadowRest } = shadow;
  return {
    planId: id,
    environment: env.name,
    analysis,
    shadow: { ...shadowRest, changes: describeChanges(changes) },
    dataChecks,
    blockers,
    executable,
    executionNote,
    confirmationPhrase: executable ? phrase : null,
    expiresAt: plan.expiresAt,
  };
}

export interface ApplyArgs {
  planId: string;
  confirmation: string;
  acknowledgeRisk?: boolean;
}

export interface ApplyResult {
  ok: boolean;
  status: "applied" | "failed" | "partial" | "refused";
  message: string;
  statementsApplied: number;
  durationMs: number;
  verification?: VerifyResult;
  followUp: string[];
}

function refuse(cfg: LoadedConfig, plan: MigrationPlan | null, message: string): ApplyResult {
  audit(cfg, { action: "refused", environment: plan?.environment, planId: plan?.id, sqlHash: plan?.sqlHash, risk: plan?.overallRisk, outcome: "refused", message });
  return { ok: false, status: "refused", message, statementsApplied: 0, durationMs: 0, followUp: [] };
}

function quoteSetting(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

export async function applyMigration(cfg: LoadedConfig, args: ApplyArgs): Promise<ApplyResult> {
  const plan = loadPlan<MigrationPlan>(cfg, args.planId);
  if (!plan) return refuse(cfg, null, `Plan ${args.planId} not found. Run migr8_preview_migration first.`);
  if (plan.status !== "previewed") return refuse(cfg, plan, `Plan ${plan.id} was already used (status: ${plan.status}). Preview again to create a new plan.`);
  if (planExpired(plan)) return refuse(cfg, plan, `Plan ${plan.id} expired at ${plan.expiresAt}. Preview again.`);
  if (sha256(plan.sql) !== plan.sqlHash) return refuse(cfg, plan, "Plan file was modified after preview (SQL hash mismatch). Preview again.");
  if (plan.blockers.length) return refuse(cfg, plan, `Plan has blockers and cannot be applied:\n- ${plan.blockers.join("\n- ")}`);

  let env: ResolvedEnvironment;
  try {
    env = resolveEnvironment(cfg, plan.environment);
  } catch (e) {
    return refuse(cfg, plan, (e as Error).message);
  }
  if (!env.executeUrl) {
    return refuse(cfg, plan, `Environment "${env.name}" has no executeUrl configured; Migr8 is read-only there. ${env.problems.join(" ")}`);
  }

  if (args.confirmation.trim().replace(/\s+/g, " ").toUpperCase() !== plan.confirmationPhrase.toUpperCase()) {
    return refuse(cfg, plan, `Confirmation does not match. The user must explicitly approve by providing exactly: "${plan.confirmationPhrase}"`);
  }
  if ((plan.overallRisk === "high" || plan.overallRisk === "critical") && !args.acknowledgeRisk) {
    return refuse(cfg, plan, `This migration is ${plan.overallRisk.toUpperCase()} risk. Re-run with acknowledge_risk=true only after the user has read the risks and explicitly accepted them.`);
  }

  // The schema must be exactly what was previewed.
  let current: SchemaSnapshot;
  try {
    current = await snapshotEnvironment(cfg, env);
  } catch (e) {
    return refuse(cfg, plan, `Could not re-inspect ${env.name} before applying: ${(e as Error).message}`);
  }
  if (fingerprint(current) !== plan.fingerprint) {
    const d = diffSnapshots({ ...plan.liveBefore, source: "preview" }, { ...current, source: "now" });
    return refuse(cfg, plan, `The schema of ${env.name} changed since the preview (${d.items.length} difference(s): ${d.items.slice(0, 5).map((i) => i.detail).join(" ")}). Preview again.`);
  }

  const started = Date.now();
  const statements = splitStatements(plan.sql).filter((s) => parseStatement(s.sql).kind !== "transaction_control");
  const analysis = analyzeMigration(plan.sql, { snapshot: current, largeTableRows: cfg.largeTableRows });
  const lockTimeout = `${parseDuration(cfg.lockTimeout, 5000)}ms`;
  const statementTimeout = `${parseDuration(cfg.statementTimeout, 900_000)}ms`;

  let db: Db;
  try {
    db = await openDb(env.executeUrl, { ssl: env.ssl, applicationName: "migr8-apply" });
  } catch (e) {
    return refuse(cfg, plan, `Could not connect with the execution connection: ${(e as Error).message}`);
  }

  let applied = 0;
  let status: ApplyResult["status"] = "applied";
  let message = "";
  try {
    if (analysis.transactional) {
      await db.exec("BEGIN");
      try {
        await db.exec(`SET LOCAL lock_timeout = ${quoteSetting(lockTimeout)}`);
        await db.exec(`SET LOCAL statement_timeout = ${quoteSetting(statementTimeout)}`);
        for (const st of statements) {
          await db.execOne(st.sql);
          applied++;
        }
        await db.exec("COMMIT");
        message = `Applied ${applied} statement(s) in one transaction.`;
      } catch (e) {
        await db.exec("ROLLBACK").catch(() => undefined);
        status = "failed";
        const failedAt = statements[applied];
        message = `Statement #${(failedAt?.index ?? applied) + 1} failed: ${explainExecError(e)} The transaction was rolled back; nothing was changed.`;
        applied = 0;
      }
    } else {
      await db.exec(`SET lock_timeout = ${quoteSetting(lockTimeout)}`);
      await db.exec(`SET statement_timeout = ${quoteSetting(statementTimeout)}`);
      for (const st of statements) {
        try {
          await db.execOne(st.sql);
          applied++;
        } catch (e) {
          status = applied > 0 ? "partial" : "failed";
          message =
            `Statement #${st.index + 1} failed: ${explainExecError(e)} ` +
            (applied > 0
              ? `${applied} earlier statement(s) were applied and remain in place (non-transactional migration).`
              : "Nothing was changed.") +
            (/CONCURRENTLY/i.test(st.sql) ? " A failed CREATE INDEX CONCURRENTLY leaves an INVALID index: drop it before retrying." : "");
          break;
        }
      }
      if (status === "applied") message = `Applied ${applied} statement(s) one by one (non-transactional migration).`;
    }
  } finally {
    await db.close();
  }

  plan.status = status as MigrationPlan["status"];
  plan.appliedAt = new Date().toISOString();
  plan.applyMessage = message;
  plan.statementsApplied = applied;
  savePlan(cfg, plan);

  let verification: VerifyResult | undefined;
  if (status !== "failed") {
    try {
      verification = await verifyMigration(cfg, plan.id, { skipAudit: true });
    } catch (e) {
      verification = { ok: false, message: `Verification could not run: ${(e as Error).message}`, missing: [], unexpected: [], matched: 0 };
    }
  }

  const durationMs = Date.now() - started;
  audit(cfg, {
    action: "apply",
    environment: plan.environment,
    planId: plan.id,
    sqlHash: plan.sqlHash,
    risk: plan.overallRisk,
    outcome: status === "applied" ? "ok" : status === "partial" ? "partial" : "failed",
    message: message + (verification ? ` Verification: ${verification.message}` : ""),
    statementsApplied: applied,
    durationMs,
    sql: plan.sql,
  });

  const followUp: string[] = [];
  if (status === "applied" && plan.name) {
    followUp.push(
      "If this migration also exists as a file managed by Prisma, mark it applied: npx prisma migrate resolve --applied <migration_folder_name>",
      "Supabase CLI: supabase migration repair --status applied <version>",
      "Drizzle: the drizzle migrator will try to run the file again unless it is recorded in its history table — prefer applying Drizzle migrations with drizzle-kit, using Migr8 for preview and verification.",
    );
  }
  if (status === "applied" && plan.rollbackSql.length) followUp.push("A rollback script is available in the plan (migr8_get_plan) — remember it restores structure, not deleted data.");

  return { ok: status === "applied", status, message, statementsApplied: applied, durationMs, verification, followUp };
}

export function explainExecError(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e);
  const code = (e as { code?: string })?.code;
  if (code === "55P03" || /lock timeout/i.test(msg)) {
    return `${msg}. The table is busy: Migr8 gave up waiting for a lock instead of blocking your application. Retry at a quieter time or raise "lockTimeout" in migr8.config.json.`;
  }
  if (code === "57014") return `${msg}. The statement exceeded statementTimeout.`;
  if (code === "25001") return `${msg}. This statement cannot run inside a transaction; put it in its own migration.`;
  return msg;
}

export interface VerifyResult {
  ok: boolean;
  message: string;
  /** Changes the preview predicted but which are not present in the database. */
  missing: string[];
  /** Changes present in the database that the preview did not predict. */
  unexpected: string[];
  matched: number;
}

export async function verifyMigration(cfg: LoadedConfig, planId: string, opts: { skipAudit?: boolean } = {}): Promise<VerifyResult> {
  const plan = loadPlan<MigrationPlan>(cfg, planId);
  if (!plan) throw new Error(`Plan ${planId} not found.`);
  const env = resolveEnvironment(cfg, plan.environment);
  const now = await snapshotEnvironment(cfg, env);
  const actual = diffSnapshots({ ...plan.liveBefore, source: "before" }, { ...now, source: "after" });
  const key = (i: DriftItem) => `${i.kind}|${i.object}`;
  const expected = new Set(plan.expectedChanges.map(key));
  const got = new Set(actual.items.map(key));
  const missing = plan.expectedChanges.filter((i) => !got.has(key(i))).map((i) => i.detail);
  const unexpected = actual.items.filter((i) => !expected.has(key(i))).map((i) => i.detail);
  const matched = plan.expectedChanges.length - missing.length;
  let message: string;
  if (!plan.expectedChanges.length && !actual.items.length) message = "No structural changes were expected and none were found.";
  else if (!missing.length && !unexpected.length) message = `Verified: all ${matched} expected change(s) are present in ${env.name}, and nothing else changed.`;
  else if (missing.length === plan.expectedChanges.length && plan.expectedChanges.length) message = `None of the ${plan.expectedChanges.length} expected change(s) are present in ${env.name} — the migration does not appear to be applied.`;
  else message = `${matched}/${plan.expectedChanges.length} expected change(s) present; ${missing.length} missing, ${unexpected.length} unexpected.`;
  if (plan.shadowInconclusive) message += " (The shadow run was inconclusive, so expectations may be incomplete.)";
  const ok = missing.length === 0 && unexpected.length === 0;
  if (!opts.skipAudit) audit(cfg, { action: "verify", environment: env.name, planId, outcome: ok ? "ok" : "failed", message });
  return { ok, message, missing, unexpected, matched };
}
