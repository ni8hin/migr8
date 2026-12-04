import pg from "pg";

export interface Db {
  kind: "pg" | "pglite";
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Execute one or more statements without parameters (simple protocol). Only for trusted, Migr8-generated SQL. */
  exec(sql: string): Promise<void>;
  /**
   * Execute exactly one statement (extended protocol). The server rejects strings that contain
   * more than one statement, so what runs is exactly what Migr8 analysed.
   */
  execOne(sql: string): Promise<void>;
  close(): Promise<void>;
}

export type SslMode = "auto" | "disable" | "require" | "no-verify" | "verify";

export interface ConnectOptions {
  ssl?: SslMode;
  connectTimeoutMs?: number;
  applicationName?: string;
}

/** In-process PGlite instances keyed by URL (pglite://memory/<name>). Used for demos and tests. */
const pgliteRegistry = new Map<string, Promise<unknown>>();

export function isPgliteUrl(url: string): boolean {
  return url.startsWith("pglite://");
}

async function openPglite(url: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  let instP = pgliteRegistry.get(url);
  if (!instP) {
    const rest = url.slice("pglite://".length);
    const dataDir = rest.startsWith("memory") ? undefined : rest;
    instP = (async () => {
      const inst = dataDir ? new PGlite(dataDir) : new PGlite();
      await inst.waitReady;
      return inst;
    })();
    pgliteRegistry.set(url, instP);
  }
  const inst = (await instP) as import("@electric-sql/pglite").PGlite;
  return {
    kind: "pglite",
    async query<T>(sql: string, params?: unknown[]) {
      const r = await inst.query(sql, params as unknown[] | undefined);
      return r.rows as T[];
    },
    async exec(sql: string) {
      await inst.exec(sql);
    },
    async execOne(sql: string) {
      await inst.query(sql);
    },
    async close() {
      /* shared instance stays open for the life of the process */
    },
  };
}

/** Close and forget a registered PGlite instance (tests). */
export async function disposePglite(url: string): Promise<void> {
  const p = pgliteRegistry.get(url);
  if (!p) return;
  pgliteRegistry.delete(url);
  const inst = (await p) as { close(): Promise<void> };
  await inst.close();
}

function sslConfig(url: string, mode: SslMode): pg.ClientConfig["ssl"] | undefined {
  if (mode === "disable") return false;
  if (mode === "no-verify" || mode === "require") return { rejectUnauthorized: false };
  if (mode === "verify") return { rejectUnauthorized: true };
  // auto: honour sslmode in the URL; otherwise use TLS (without CA pinning) for well-known hosted providers
  if (/[?&]sslmode=/i.test(url)) return undefined;
  if (/supabase\.(co|com)|neon\.tech|render\.com|rds\.amazonaws\.com|azure\.com|digitalocean|aivencloud|railway\.app|timescale/i.test(url)) {
    return { rejectUnauthorized: false };
  }
  return undefined;
}

export async function openDb(url: string, options: ConnectOptions = {}): Promise<Db> {
  if (isPgliteUrl(url)) return openPglite(url);
  if (!/^postgres(ql)?:\/\//i.test(url)) {
    throw new Error("Unsupported connection URL. Migr8 currently supports PostgreSQL (postgres:// or postgresql://), including Supabase.");
  }
  // pg treats sslmode=require as verify-full in recent versions; map it to "no-verify" semantics like libpq.
  let connectionString = url;
  let mode = options.ssl ?? "auto";
  const m = /[?&]sslmode=([^&]+)/i.exec(url);
  if (m && mode === "auto") {
    const v = m[1].toLowerCase();
    if (v === "require" || v === "prefer" || v === "allow" || v === "no-verify") {
      mode = v === "allow" || v === "prefer" ? "auto" : "no-verify";
      connectionString = url.replace(/([?&])sslmode=[^&]+&?/i, "$1").replace(/[?&]$/, "");
    }
  }
  const client = new pg.Client({
    connectionString,
    ssl: sslConfig(connectionString, mode),
    connectionTimeoutMillis: options.connectTimeoutMs ?? 15_000,
    application_name: options.applicationName ?? "migr8",
  });
  // Never let an idle-connection error crash the MCP server.
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => undefined);
    throw new Error(explainConnectError(err));
  }
  return {
    kind: "pg",
    async query<T>(sql: string, params?: unknown[]) {
      const r = await client.query(sql, params as unknown[] | undefined);
      return r.rows as T[];
    },
    async exec(sql: string) {
      await client.query(sql);
    },
    async execOne(sql: string) {
      await client.query({ text: sql, queryMode: "extended" } as pg.QueryConfig);
    },
    async close() {
      await client.end().catch(() => undefined);
    },
  };
}

export function explainConnectError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string })?.code;
  if (/self[- ]signed|unable to verify|certificate/i.test(msg)) {
    return `TLS certificate could not be verified (${msg}). Add ?sslmode=no-verify to the URL or set "ssl": "no-verify" for this environment in migr8.config.json.`;
  }
  if (code === "ECONNREFUSED") return `Connection refused (${msg}). Is the database running and the host/port correct?`;
  if (code === "ENOTFOUND") return `Host not found (${msg}). Check the hostname in the connection URL.`;
  if (code === "28P01") return "Authentication failed: wrong user or password.";
  if (code === "3D000") return `Database does not exist (${msg}).`;
  if (/timeout/i.test(msg)) return `Connection timed out (${msg}). Check network access / IP allow-lists.`;
  if (/does not support SSL|server does not support SSL/i.test(msg)) return `${msg}. Add ?sslmode=disable or set "ssl": "disable" for this environment.`;
  return msg;
}

/**
 * Run `fn` inside a READ ONLY transaction that is always rolled back.
 * Works through connection poolers (PgBouncer/Supavisor) because nothing relies on session state.
 */
export async function withReadOnly<T>(db: Db, fn: (db: Db) => Promise<T>, statementTimeoutMs = 30_000): Promise<T> {
  await db.exec("BEGIN READ ONLY");
  try {
    await db.exec(`SET LOCAL statement_timeout = ${Math.max(0, Math.floor(statementTimeoutMs))}`);
    return await fn(db);
  } finally {
    await db.exec("ROLLBACK").catch(() => undefined);
  }
}

/** Redact credentials from a connection URL for display/logging. */
export function redactUrl(url: string): string {
  try {
    if (isPgliteUrl(url)) return url;
    const u = new URL(url);
    if (u.password) u.password = "****";
    return u.toString();
  } catch {
    return "<unparseable url>";
  }
}
