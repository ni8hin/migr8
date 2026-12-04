import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LoadedConfig } from "../config.js";

export function stateDir(cfg: LoadedConfig): string {
  const dir = path.resolve(cfg.projectDir, cfg.stateDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const gi = path.join(dir, ".gitignore");
  if (!existsSync(gi)) {
    // Plans contain schema snapshots and are machine-local; the audit log and rollbacks may be committed.
    writeFileSync(gi, "plans/\n", "utf8");
  }
  return dir;
}

export interface AuditEntry {
  ts: string;
  action: "preview" | "apply" | "verify" | "write_migration" | "refused";
  environment?: string;
  planId?: string;
  sqlHash?: string;
  risk?: string;
  outcome: "ok" | "failed" | "refused" | "partial";
  message?: string;
  statementsApplied?: number;
  durationMs?: number;
  user?: string;
  sql?: string;
  files?: string[];
}

function currentUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return "unknown";
  }
}

export function audit(cfg: LoadedConfig, entry: Omit<AuditEntry, "ts" | "user">): void {
  try {
    const file = path.join(stateDir(cfg), "audit.jsonl");
    const line: AuditEntry = { ts: new Date().toISOString(), user: currentUser(), ...entry };
    appendFileSync(file, JSON.stringify(line) + "\n", "utf8");
  } catch {
    /* auditing must never break the workflow, but callers surface failures via result */
  }
}

export function readAudit(cfg: LoadedConfig, limit = 50): AuditEntry[] {
  const file = path.join(path.resolve(cfg.projectDir, cfg.stateDir), "audit.jsonl");
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const out: AuditEntry[] = [];
  for (const l of lines.slice(-limit)) {
    try {
      out.push(JSON.parse(l) as AuditEntry);
    } catch {
      /* skip corrupt line */
    }
  }
  return out.reverse();
}

export function plansDir(cfg: LoadedConfig): string {
  const d = path.join(stateDir(cfg), "plans");
  mkdirSync(d, { recursive: true });
  return d;
}

export function savePlan<T extends { id: string }>(cfg: LoadedConfig, plan: T): void {
  writeFileSync(path.join(plansDir(cfg), `${plan.id}.json`), JSON.stringify(plan, null, 2), "utf8");
}

export function loadPlan<T>(cfg: LoadedConfig, id: string): T | null {
  if (!/^[a-f0-9]{6,32}$/i.test(id)) return null;
  const f = path.join(plansDir(cfg), `${id}.json`);
  if (!existsSync(f)) return null;
  return JSON.parse(readFileSync(f, "utf8")) as T;
}

export function listPlanIds(cfg: LoadedConfig): string[] {
  const d = plansDir(cfg);
  return readdirSync(d)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""));
}
