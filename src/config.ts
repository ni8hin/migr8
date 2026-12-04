import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { SslMode } from "./db/connection.js";

export interface EnvironmentConfig {
  /** Read-only connection (introspection, drift, data checks). "env:VAR" or a literal URL. */
  url?: string;
  /** Separate connection allowed to execute migrations. Without it the environment is read-only. */
  executeUrl?: string;
  /** Protected environments (production) require extra acknowledgement for risky migrations. */
  protected?: boolean;
  ssl?: SslMode;
  /** Override schemas for this environment. */
  schemas?: string[];
}

export interface Migr8Config {
  environments: Record<string, EnvironmentConfig>;
  schemas: string[];
  migrations: {
    tool: "auto" | "prisma" | "drizzle" | "supabase" | "sql";
    dir?: string;
  };
  largeTableRows: number;
  lockTimeout: string;
  statementTimeout: string;
  /** Where plans and the audit log are stored, relative to the project. */
  stateDir: string;
  /** Run data checks (NULL / duplicate / orphan counts) on tables up to this many rows. 0 disables. */
  dataCheckMaxRows: number;
}

export interface LoadedConfig extends Migr8Config {
  projectDir: string;
  configFile: string | null;
  notes: string[];
}

export interface ResolvedEnvironment {
  name: string;
  readUrl: string | null;
  executeUrl: string | null;
  protected: boolean;
  ssl: SslMode;
  schemas: string[];
  /** Why a URL could not be resolved. */
  problems: string[];
}

const DEFAULTS: Migr8Config = {
  environments: {},
  schemas: ["public"],
  migrations: { tool: "auto" },
  largeTableRows: 100_000,
  lockTimeout: "5s",
  statementTimeout: "15min",
  stateDir: ".migr8",
  dataCheckMaxRows: 5_000_000,
};

export function projectDir(): string {
  return path.resolve(process.env.MIGR8_PROJECT_DIR || process.cwd());
}

/** Minimal .env parser: KEY=VALUE, optional quotes, # comments, `export` prefix. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      const quote = v[0];
      v = v.slice(1, -1);
      if (quote === '"') v = v.replace(/\\n/g, "\n").replace(/\\"/g, '"');
    } else {
      const hash = v.search(/\s#/);
      if (hash >= 0) v = v.slice(0, hash);
      v = v.trim();
    }
    out[m[1]] = v;
  }
  return out;
}

let envLoadedFor: string | null = null;

/** Load .env files from the project without overriding variables already set. */
export function loadDotenv(dir: string): void {
  if (envLoadedFor === dir) return;
  envLoadedFor = dir;
  for (const f of [".env.local", ".env"]) {
    const p = path.join(dir, f);
    if (!existsSync(p)) continue;
    try {
      const vars = parseDotenv(readFileSync(p, "utf8"));
      for (const [k, v] of Object.entries(vars)) if (process.env[k] === undefined) process.env[k] = v;
    } catch {
      /* ignore unreadable env files */
    }
  }
}

export function loadConfig(dir = projectDir()): LoadedConfig {
  loadDotenv(dir);
  const notes: string[] = [];
  let fileCfg: Partial<Migr8Config> = {};
  let configFile: string | null = null;
  const explicit = process.env.MIGR8_CONFIG;
  const candidates = explicit ? [path.resolve(dir, explicit)] : [path.join(dir, "migr8.config.json"), path.join(dir, ".migr8", "config.json")];
  for (const c of candidates) {
    if (existsSync(c)) {
      try {
        fileCfg = JSON.parse(readFileSync(c, "utf8")) as Partial<Migr8Config>;
        configFile = c;
      } catch (e) {
        throw new Error(`Could not parse ${c}: ${(e as Error).message}`);
      }
      break;
    }
  }
  const cfg: LoadedConfig = {
    ...DEFAULTS,
    ...fileCfg,
    migrations: { ...DEFAULTS.migrations, ...(fileCfg.migrations ?? {}) },
    environments: { ...(fileCfg.environments ?? {}) },
    projectDir: dir,
    configFile,
    notes,
  };

  if (Object.keys(cfg.environments).length === 0) {
    // Zero-config: a single environment from common variables.
    const read = process.env.MIGR8_DATABASE_URL ? "env:MIGR8_DATABASE_URL" : process.env.DATABASE_URL ? "env:DATABASE_URL" : undefined;
    const direct = process.env.DIRECT_URL ? "env:DIRECT_URL" : undefined;
    cfg.environments.default = {
      url: read ?? direct,
      executeUrl: process.env.MIGR8_EXECUTE_URL ? "env:MIGR8_EXECUTE_URL" : undefined,
    };
    notes.push(
      configFile
        ? "Config file has no environments; using DATABASE_URL as the 'default' environment."
        : "No migr8.config.json found; using DATABASE_URL (read-only) as the 'default' environment. Set MIGR8_EXECUTE_URL to allow execution.",
    );
  }
  return cfg;
}

function resolveRef(ref: string | undefined, label: string, problems: string[]): string | null {
  if (!ref) return null;
  if (ref.startsWith("env:")) {
    const name = ref.slice(4);
    const v = process.env[name];
    if (!v) {
      problems.push(`${label}: environment variable ${name} is not set.`);
      return null;
    }
    return v;
  }
  return ref;
}

export function resolveEnvironment(cfg: LoadedConfig, name?: string): ResolvedEnvironment {
  const names = Object.keys(cfg.environments);
  const envName = name ?? (names.length === 1 ? names[0] : undefined);
  if (!envName) {
    throw new Error(`Specify an environment. Available: ${names.join(", ") || "(none)"}.`);
  }
  const env = cfg.environments[envName];
  if (!env) throw new Error(`Unknown environment "${envName}". Available: ${names.join(", ") || "(none)"}.`);
  const problems: string[] = [];
  const readUrl = resolveRef(env.url, "url", problems);
  const executeUrl = resolveRef(env.executeUrl, "executeUrl", problems);
  return {
    name: envName,
    readUrl: readUrl ?? null,
    executeUrl: executeUrl ?? null,
    protected: env.protected ?? /^(prod|production|live|main)$/i.test(envName),
    ssl: env.ssl ?? "auto",
    schemas: env.schemas ?? cfg.schemas,
    problems,
  };
}

/** Parse "5s", "500ms", "2min", "1h" into milliseconds. */
export function parseDuration(v: string | number | undefined, fallbackMs: number): number {
  if (v === undefined || v === null || v === "") return fallbackMs;
  if (typeof v === "number") return v;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h)?\s*$/i.exec(v);
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  const unit = (m[2] ?? "ms").toLowerCase();
  const mult = unit === "ms" ? 1 : unit === "s" || unit === "sec" ? 1000 : unit === "m" || unit === "min" ? 60_000 : 3_600_000;
  return Math.round(n * mult);
}
