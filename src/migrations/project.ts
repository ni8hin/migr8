import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LoadedConfig } from "../config.js";
import type { Db } from "../db/connection.js";
import { withReadOnly } from "../db/connection.js";
import { splitStatements } from "../sql/splitter.js";
import { qualified } from "../util/ident.js";

export type MigrationTool = "prisma" | "drizzle" | "supabase" | "sql";

export interface MigrationProject {
  tool: MigrationTool;
  /** Absolute directory holding migrations. */
  dir: string;
  detectedTools: MigrationTool[];
  /** Drizzle: table storing applied migrations. */
  historyTable?: { schema: string; table: string };
  notes: string[];
}

export interface LocalMigration {
  name: string;
  file: string;
  /** Prisma/Supabase/SQL: sortable version; Drizzle: journal `when` (ms). */
  version: string;
  checksum: string;
}

const PRISMA_DIR_RE = /^\d{14}_.+/;

function readText(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function findPrismaSchema(dir: string): string | null {
  const pkg = readText(path.join(dir, "package.json"));
  if (pkg) {
    try {
      const j = JSON.parse(pkg) as { prisma?: { schema?: string } };
      if (j.prisma?.schema) {
        const p = path.resolve(dir, j.prisma.schema);
        if (existsSync(p)) return p;
      }
    } catch {
      /* ignore */
    }
  }
  for (const rel of ["prisma.config.ts", "prisma.config.js", "prisma.config.mjs"]) {
    const t = readText(path.join(dir, rel));
    const m = t && /schema\s*:\s*['"`]([^'"`]+)['"`]/.exec(t);
    if (m) {
      const p = path.resolve(dir, m[1]);
      if (existsSync(p)) return p;
    }
  }
  for (const rel of ["prisma/schema.prisma", "schema.prisma", "prisma/schema"]) {
    const p = path.join(dir, rel);
    if (existsSync(p)) return p;
  }
  return null;
}

function findDrizzleConfig(dir: string): { out: string; schema: string; table: string } | null {
  for (const f of ["drizzle.config.ts", "drizzle.config.js", "drizzle.config.mjs", "drizzle.config.cjs", "drizzle.config.json"]) {
    const t = readText(path.join(dir, f));
    if (t === null) continue;
    const out = /["']?out["']?\s*:\s*['"`]([^'"`]+)['"`]/.exec(t)?.[1] ?? "drizzle";
    const migBlock = /migrations\s*:\s*\{([^}]*)\}/.exec(t)?.[1] ?? "";
    const table = /table\s*:\s*['"`]([^'"`]+)['"`]/.exec(migBlock)?.[1] ?? "__drizzle_migrations";
    const schema = /schema\s*:\s*['"`]([^'"`]+)['"`]/.exec(migBlock)?.[1] ?? "drizzle";
    return { out: path.resolve(dir, out), schema, table };
  }
  return null;
}

export function detectProject(cfg: LoadedConfig): MigrationProject {
  const dir = cfg.projectDir;
  const notes: string[] = [];
  const detected: MigrationTool[] = [];
  const prismaSchema = findPrismaSchema(dir);
  if (prismaSchema) detected.push("prisma");
  const drizzle = findDrizzleConfig(dir);
  if (drizzle) detected.push("drizzle");
  if (existsSync(path.join(dir, "supabase", "migrations")) || existsSync(path.join(dir, "supabase", "config.toml"))) detected.push("supabase");

  let tool: MigrationTool;
  if (cfg.migrations.tool !== "auto") tool = cfg.migrations.tool;
  else tool = detected[0] ?? "sql";
  if (detected.length > 1 && cfg.migrations.tool === "auto") {
    notes.push(`Several migration tools detected (${detected.join(", ")}); using ${tool}. Set "migrations.tool" in migr8.config.json to choose.`);
  }

  let migDir: string;
  if (cfg.migrations.dir) migDir = path.resolve(dir, cfg.migrations.dir);
  else if (tool === "prisma") {
    const base = prismaSchema ? (statSync(prismaSchema).isDirectory() ? prismaSchema : path.dirname(prismaSchema)) : path.join(dir, "prisma");
    migDir = path.join(base, "migrations");
  } else if (tool === "drizzle") migDir = drizzle?.out ?? path.join(dir, "drizzle");
  else if (tool === "supabase") migDir = path.join(dir, "supabase", "migrations");
  else migDir = path.join(dir, "migrations");

  return {
    tool,
    dir: migDir,
    detectedTools: detected,
    historyTable: tool === "drizzle" ? { schema: drizzle?.schema ?? "drizzle", table: drizzle?.table ?? "__drizzle_migrations" } : undefined,
    notes,
  };
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

interface DrizzleJournal {
  version?: string;
  dialect?: string;
  entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
}

function readJournal(dir: string): DrizzleJournal | null {
  const t = readText(path.join(dir, "meta", "_journal.json"));
  if (!t) return null;
  try {
    return JSON.parse(t) as DrizzleJournal;
  } catch {
    return null;
  }
}

export function listLocalMigrations(p: MigrationProject): LocalMigration[] {
  if (!existsSync(p.dir)) return [];
  const out: LocalMigration[] = [];
  if (p.tool === "prisma") {
    for (const d of readdirSync(p.dir).sort()) {
      if (!PRISMA_DIR_RE.test(d)) continue;
      const f = path.join(p.dir, d, "migration.sql");
      const t = readText(f);
      if (t === null) continue;
      out.push({ name: d, file: f, version: d.slice(0, 14), checksum: sha256(t) });
    }
  } else if (p.tool === "drizzle") {
    const j = readJournal(p.dir);
    for (const e of j?.entries ?? []) {
      const f = path.join(p.dir, `${e.tag}.sql`);
      const t = readText(f) ?? "";
      out.push({ name: e.tag, file: f, version: String(e.when), checksum: sha256(t) });
    }
  } else {
    for (const f of readdirSync(p.dir).sort()) {
      if (!f.endsWith(".sql") || f.endsWith(".down.sql")) continue;
      const full = path.join(p.dir, f);
      const t = readText(full) ?? "";
      const version = p.tool === "supabase" ? (/^(\d+)_/.exec(f)?.[1] ?? f) : f.replace(/\.sql$/, "");
      out.push({ name: f.replace(/\.sql$/, ""), file: full, version, checksum: sha256(t) });
    }
  }
  return out;
}

export interface AppliedMigration {
  name: string;
  version: string;
  appliedAt: string | null;
  failed: boolean;
  checksum?: string;
}

export interface MigrationStatus {
  tool: MigrationTool;
  dir: string;
  historyTable: string | null;
  historyFound: boolean;
  local: number;
  applied: AppliedMigration[];
  pending: string[];
  failed: string[];
  /** Applied in the database but missing locally (deleted/renamed file or applied from another branch). */
  unknownApplied: string[];
  /** Local file changed after it was applied. */
  modifiedAfterApply: string[];
  lastApplied: string | null;
  notes: string[];
}

function prismaSchemaFromUrl(url: string | null): string | null {
  if (!url) return null;
  return /[?&]schema=([^&]+)/.exec(url)?.[1] ?? null;
}

export async function migrationStatus(db: Db, p: MigrationProject, readUrl: string | null): Promise<MigrationStatus> {
  const local = listLocalMigrations(p);
  const notes = [...p.notes];
  let historyTable: string | null = null;
  let applied: AppliedMigration[] = [];
  let historyFound = false;

  await withReadOnly(db, async (ro) => {
    const exists = async (qname: string) => {
      const r = await ro.query<{ t: string | null }>("SELECT to_regclass($1)::text AS t", [qname]);
      return !!r[0]?.t;
    };
    if (p.tool === "prisma") {
      const schema = prismaSchemaFromUrl(readUrl);
      historyTable = schema ? qualified(schema, "_prisma_migrations", true) : "_prisma_migrations";
      if (await exists(historyTable)) {
        historyFound = true;
        const rows = await ro.query<{ migration_name: string; finished_at: Date | string | null; rolled_back_at: Date | string | null; checksum: string }>(
          `SELECT migration_name, finished_at, rolled_back_at, checksum FROM ${historyTable} ORDER BY started_at, migration_name`,
        );
        applied = rows
          .filter((r) => !r.rolled_back_at)
          .map((r) => ({
            name: r.migration_name,
            version: r.migration_name.slice(0, 14),
            appliedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
            failed: !r.finished_at,
            checksum: r.checksum,
          }));
      }
    } else if (p.tool === "drizzle") {
      const ht = p.historyTable ?? { schema: "drizzle", table: "__drizzle_migrations" };
      historyTable = qualified(ht.schema, ht.table, true);
      if (await exists(historyTable)) {
        historyFound = true;
        const rows = await ro.query<{ hash: string; created_at: string | number }>(`SELECT hash, created_at FROM ${historyTable} ORDER BY created_at`);
        applied = rows.map((r) => ({ name: r.hash.slice(0, 12), version: String(r.created_at), appliedAt: new Date(Number(r.created_at)).toISOString(), failed: false, checksum: r.hash }));
      }
    } else if (p.tool === "supabase") {
      historyTable = "supabase_migrations.schema_migrations";
      if (await exists(historyTable)) {
        historyFound = true;
        const rows = await ro.query<{ version: string; name: string | null }>(`SELECT version::text AS version, name FROM supabase_migrations.schema_migrations ORDER BY version`);
        applied = rows.map((r) => ({ name: r.name ? `${r.version}_${r.name}` : r.version, version: r.version, appliedAt: null, failed: false }));
      }
    } else {
      for (const cand of ["schema_migrations", "migrations", "knex_migrations", "flyway_schema_history"]) {
        if (await exists(cand)) {
          notes.push(`Found a table named ${cand}; Migr8 does not read its format for plain SQL projects.`);
          break;
        }
      }
    }
  });

  let pending: string[] = [];
  let unknownApplied: string[] = [];
  const modified: string[] = [];
  const failed = applied.filter((a) => a.failed).map((a) => a.name);

  if (p.tool === "drizzle") {
    const lastWhen = applied.reduce((m, a) => Math.max(m, Number(a.version)), 0);
    pending = local.filter((l) => Number(l.version) > lastWhen).map((l) => l.name);
    const hashes = new Set(applied.map((a) => a.checksum));
    for (const l of local) if (Number(l.version) <= lastWhen && !hashes.has(l.checksum)) modified.push(l.name);
    if (modified.length) notes.push("Drizzle hashes of some applied files do not match the history table (file edited after apply, or applied from a different version).");
  } else if (p.tool === "prisma" || p.tool === "supabase") {
    const key = (s: string) => (p.tool === "supabase" ? s.split("_")[0] : s);
    const appliedKeys = new Set(applied.filter((a) => !a.failed).map((a) => (p.tool === "supabase" ? a.version : a.name)));
    pending = local.filter((l) => !appliedKeys.has(p.tool === "supabase" ? l.version : l.name)).map((l) => l.name);
    const localKeys = new Set(local.map((l) => key(p.tool === "supabase" ? l.version : l.name)));
    unknownApplied = applied.filter((a) => !localKeys.has(p.tool === "supabase" ? a.version : a.name)).map((a) => a.name);
    if (p.tool === "prisma") {
      const byName = new Map(applied.map((a) => [a.name, a]));
      for (const l of local) {
        const a = byName.get(l.name);
        if (a?.checksum && a.checksum !== l.checksum) modified.push(l.name);
      }
    }
  } else {
    pending = [];
    notes.push("Plain SQL project: applied state is not tracked by a known tool, so pending migrations cannot be determined.");
  }

  if (!historyFound && historyTable) notes.push(`History table ${historyTable} not found — no migrations have been applied by ${p.tool} in this database (or the URL points to a different schema).`);

  const lastOk = applied.filter((a) => !a.failed).at(-1);
  return {
    tool: p.tool,
    dir: p.dir,
    historyTable,
    historyFound,
    local: local.length,
    applied,
    pending,
    failed,
    unknownApplied,
    modifiedAfterApply: modified,
    lastApplied: lastOk?.name ?? null,
    notes,
  };
}

export function timestamp(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return s || "migration";
}

export interface WrittenMigration {
  tool: MigrationTool;
  name: string;
  files: string[];
  rollbackFile: string | null;
  nextSteps: string[];
}

function header(name: string, risk?: string): string {
  return `-- Migration: ${name}\n-- Generated with Migr8${risk ? ` (risk: ${risk})` : ""}. Review before applying.\n\n`;
}

/** Write a migration in the project's native format. Never overwrites existing files. */
export function writeMigration(
  cfg: LoadedConfig,
  p: MigrationProject,
  args: { name: string; sql: string; rollbackSql?: string; risk?: string },
): WrittenMigration {
  const slug = slugify(args.name);
  const ts = timestamp();
  const body = args.sql.trim().replace(/;?\s*$/, ";") + "\n";
  const files: string[] = [];
  const nextSteps: string[] = [];
  let name: string;
  mkdirSync(p.dir, { recursive: true });

  const writeNew = (file: string, content: string) => {
    if (existsSync(file)) throw new Error(`Refusing to overwrite existing file ${file}`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    files.push(file);
  };

  if (p.tool === "prisma") {
    name = `${ts}_${slug}`;
    writeNew(path.join(p.dir, name, "migration.sql"), header(args.name, args.risk) + body);
    nextSteps.push(
      "Update schema.prisma so it matches this migration (otherwise `prisma migrate dev` reports drift and wants to reset).",
      "Check with: npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url <url>",
      "Apply in deployed environments with: npx prisma migrate deploy (or use migr8_apply_migration and then `npx prisma migrate resolve --applied " + name + "`).",
    );
  } else if (p.tool === "drizzle") {
    const journal = readJournal(p.dir) ?? { version: "7", dialect: "postgresql", entries: [] };
    const idx = journal.entries.length ? Math.max(...journal.entries.map((e) => e.idx)) + 1 : 0;
    name = `${String(idx).padStart(4, "0")}_${slug}`;
    const stmts = splitStatements(body).map((s) => `${s.sql};`);
    writeNew(path.join(p.dir, `${name}.sql`), stmts.join("\n--> statement-breakpoint\n") + "\n");
    // keep drizzle-kit's snapshot chain intact: copy the previous snapshot with a new id
    const metaDir = path.join(p.dir, "meta");
    const prev = journal.entries.length ? journal.entries.reduce((a, b) => (a.idx > b.idx ? a : b)) : null;
    if (prev) {
      const prevSnap = path.join(metaDir, `${String(prev.idx).padStart(4, "0")}_snapshot.json`);
      const t = readText(prevSnap);
      if (t) {
        try {
          const snap = JSON.parse(t) as { id?: string; prevId?: string };
          const newSnap = { ...snap, prevId: snap.id, id: randomUUID() };
          writeNew(path.join(metaDir, `${String(idx).padStart(4, "0")}_snapshot.json`), JSON.stringify(newSnap, null, 2));
        } catch {
          nextSteps.push("Could not copy the previous drizzle snapshot; run `npx drizzle-kit generate --custom` if drizzle-kit complains.");
        }
      }
    }
    journal.entries.push({ idx, version: prev?.version ?? journal.version ?? "7", when: Date.now(), tag: name, breakpoints: true });
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(path.join(metaDir, "_journal.json"), JSON.stringify(journal, null, 2), "utf8");
    files.push(path.join(metaDir, "_journal.json"));
    nextSteps.push(
      "Update your Drizzle schema (schema.ts) to match, so the next `drizzle-kit generate` does not try to recreate this change.",
      "Apply with your Drizzle migrator / `npx drizzle-kit migrate`, or via migr8_apply_migration.",
    );
  } else if (p.tool === "supabase") {
    name = `${ts}_${slug}`;
    writeNew(path.join(p.dir, `${name}.sql`), header(args.name, args.risk) + body);
    nextSteps.push("Apply locally with `supabase migration up` (or `supabase db reset`), and remotely with `supabase db push`, or via migr8_apply_migration.");
  } else {
    name = `${ts}_${slug}`;
    writeNew(path.join(p.dir, `${name}.sql`), header(args.name, args.risk) + body);
  }

  let rollbackFile: string | null = null;
  if (args.rollbackSql && args.rollbackSql.trim()) {
    const rb = `-- Rollback for ${name} (generated by Migr8). A rollback restores structure, not deleted data.\n\n${args.rollbackSql.trim()}\n`;
    rollbackFile = p.tool === "sql" ? path.join(p.dir, `${name}.down.sql`) : path.join(cfg.projectDir, cfg.stateDir, "rollbacks", `${name}.down.sql`);
    writeNew(rollbackFile, rb);
  }
  return { tool: p.tool, name, files, rollbackFile, nextSteps };
}
