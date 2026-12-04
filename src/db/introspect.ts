import type { Db } from "./connection.js";
import { withReadOnly } from "./connection.js";
import type {
  ColumnInfo,
  ConstraintInfo,
  ConstraintType,
  EnumInfo,
  IndexInfo,
  SchemaSnapshot,
  SequenceInfo,
  TableInfo,
  ViewInfo,
} from "../schema/types.js";

export interface IntrospectOptions {
  /** Schemas to include. Default: ["public"]. Use ["*"] for every non-system schema. */
  schemas?: string[];
  source?: string;
  statementTimeoutMs?: number;
}

const SYSTEM_SCHEMAS = ["pg_catalog", "information_schema", "pg_toast"];

/** Supabase-managed schemas skipped when "*" is used. */
const MANAGED_SCHEMAS = [
  "auth",
  "storage",
  "realtime",
  "supabase_functions",
  "supabase_migrations",
  "extensions",
  "graphql",
  "graphql_public",
  "pgbouncer",
  "pgsodium",
  "pgsodium_masks",
  "vault",
  "net",
  "cron",
  "_realtime",
  "_analytics",
  "drizzle",
];

/** Read the full structure of a PostgreSQL database inside a read-only transaction. */
export async function introspect(db: Db, options: IntrospectOptions = {}): Promise<SchemaSnapshot> {
  return withReadOnly(
    db,
    async (ro) => {
      const version = await ro.query<{ v: string; n: string }>(
        "SELECT current_setting('server_version') AS v, current_setting('server_version_num') AS n",
      );
      const requested = options.schemas?.length ? options.schemas : ["public"];
      let schemas: string[];
      if (requested.includes("*")) {
        const rows = await ro.query<{ nspname: string }>(
          `SELECT nspname FROM pg_namespace
           WHERE nspname <> ALL($1::text[]) AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%'
           ORDER BY nspname`,
          [[...SYSTEM_SCHEMAS, ...MANAGED_SCHEMAS]],
        );
        schemas = rows.map((r) => r.nspname);
      } else {
        const rows = await ro.query<{ nspname: string }>("SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[]) ORDER BY nspname", [requested]);
        schemas = rows.map((r) => r.nspname);
      }

      const tableRows = await ro.query<{
        oid: number;
        schema: string;
        name: string;
        kind: string;
        reltuples: number;
        bytes: string | number;
      }>(
        `SELECT c.oid::int AS oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
                c.reltuples::float8 AS reltuples, pg_total_relation_size(c.oid)::bigint AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r','p') AND n.nspname = ANY($1::text[]) AND NOT c.relispartition
         ORDER BY n.nspname, c.relname`,
        [schemas],
      );
      const oids = tableRows.map((t) => t.oid);

      const colRows = oids.length
        ? await ro.query<{
            oid: number;
            name: string;
            type: string;
            notnull: boolean;
            def: string | null;
            identity: string;
            generated: string;
            pos: number;
          }>(
            `SELECT a.attrelid::int AS oid, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
                    a.attnotnull AS notnull, pg_get_expr(d.adbin, d.adrelid) AS def,
                    a.attidentity::text AS identity, a.attgenerated::text AS generated, a.attnum::int AS pos
             FROM pg_attribute a
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attrelid, a.attnum`,
            [oids],
          )
        : [];

      const conRows = oids.length
        ? await ro.query<{
            oid: number;
            name: string;
            type: string;
            def: string;
            validated: boolean;
            cols: string[] | null;
            refschema: string | null;
            reftable: string | null;
          }>(
            `SELECT c.conrelid::int AS oid, c.conname AS name, c.contype::text AS type,
                    pg_get_constraintdef(c.oid) AS def, c.convalidated AS validated,
                    ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord)
                          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS cols,
                    rn.nspname AS refschema, rc.relname AS reftable
             FROM pg_constraint c
             LEFT JOIN pg_class rc ON rc.oid = c.confrelid
             LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
             WHERE c.conrelid = ANY($1::oid[]) AND c.contype IN ('p','u','f','c','x')
             ORDER BY c.conrelid, c.conname`,
            [oids],
          )
        : [];

      const idxRows = oids.length
        ? await ro.query<{
            oid: number;
            name: string;
            def: string;
            unique: boolean;
            primary: boolean;
            valid: boolean;
            constraint: string | null;
            cols: string[] | null;
          }>(
            `SELECT i.indrelid::int AS oid, ic.relname AS name, pg_get_indexdef(i.indexrelid) AS def,
                    i.indisunique AS unique, i.indisprimary AS primary, i.indisvalid AS valid,
                    con.conname AS constraint,
                    ARRAY(SELECT CASE WHEN k.attnum = 0 THEN '<expr>' ELSE a.attname::text END
                          FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                          LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                          ORDER BY k.ord) AS cols
             FROM pg_index i
             JOIN pg_class ic ON ic.oid = i.indexrelid
             LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.contype IN ('p','u','x')
             WHERE i.indrelid = ANY($1::oid[])
             ORDER BY i.indrelid, ic.relname`,
            [oids],
          )
        : [];

      const enumRows = await ro.query<{ schema: string; name: string; values: string[] }>(
        `SELECT n.nspname AS schema, t.typname AS name,
                ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS values
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
         WHERE t.typtype = 'e' AND n.nspname = ANY($1::text[])
         ORDER BY n.nspname, t.typname`,
        [schemas],
      );

      const seqRows = await ro.query<{ schema: string; name: string }>(
        `SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'S' AND n.nspname = ANY($1::text[]) ORDER BY 1, 2`,
        [schemas],
      );

      const viewRows = await ro.query<{ schema: string; name: string; kind: string; def: string | null }>(
        `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind, pg_get_viewdef(c.oid) AS def FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('v','m') AND n.nspname = ANY($1::text[]) ORDER BY 1, 2`,
        [schemas],
      );

      const extRows = await ro.query<{ extname: string }>("SELECT extname FROM pg_extension ORDER BY extname");

      const byOid = new Map<number, TableInfo>();
      const tables: TableInfo[] = tableRows.map((t) => {
        const info: TableInfo = {
          schema: t.schema,
          name: t.name,
          kind: t.kind,
          columns: [],
          constraints: [],
          indexes: [],
          estimatedRows: Number(t.reltuples),
          totalBytes: Number(t.bytes),
        };
        byOid.set(Number(t.oid), info);
        return info;
      });

      for (const c of colRows) {
        const t = byOid.get(Number(c.oid));
        if (!t) continue;
        const col: ColumnInfo = {
          name: c.name,
          type: c.type,
          nullable: !c.notnull,
          default: c.generated === "s" ? null : c.def,
          identity: c.identity ?? "",
          generated: c.generated === "s" ? c.def : null,
          position: Number(c.pos),
        };
        t.columns.push(col);
      }
      for (const c of conRows) {
        const t = byOid.get(Number(c.oid));
        if (!t) continue;
        const con: ConstraintInfo = {
          name: c.name,
          type: c.type as ConstraintType,
          definition: c.def,
          columns: c.cols ?? [],
          validated: c.validated,
        };
        if (c.type === "f" && c.reftable) con.references = `${c.refschema}.${c.reftable}`;
        t.constraints.push(con);
      }
      for (const i of idxRows) {
        const t = byOid.get(Number(i.oid));
        if (!t) continue;
        const idx: IndexInfo = {
          name: i.name,
          definition: i.def,
          unique: i.unique,
          primary: i.primary,
          valid: i.valid,
          constraint: i.constraint,
          columns: i.cols ?? [],
        };
        t.indexes.push(idx);
      }

      // PostgreSQL 14+ reports -1 for never-analysed tables; fall back to a cheap estimate.
      for (const t of tables) {
        if (t.estimatedRows < 0 && t.totalBytes <= 8192 * 2) t.estimatedRows = 0;
      }

      const enums: EnumInfo[] = enumRows.map((e) => ({ schema: e.schema, name: e.name, values: e.values ?? [] }));
      const sequences: SequenceInfo[] = seqRows.map((s) => ({ schema: s.schema, name: s.name }));
      const views: ViewInfo[] = viewRows.map((v) => ({ schema: v.schema, name: v.name, materialized: v.kind === "m", definition: v.def ?? undefined }));

      return {
        migr8: 1,
        takenAt: new Date().toISOString(),
        source: options.source ?? "database",
        dialect: "postgres",
        serverVersion: version[0]?.v ?? "unknown",
        serverVersionNum: Number(version[0]?.n ?? 0),
        schemas,
        tables,
        enums,
        sequences,
        views,
        extensions: extRows.map((e) => e.extname),
      } satisfies SchemaSnapshot;
    },
    options.statementTimeoutMs ?? 30_000,
  );
}

/** Compact, human-readable schema summary for an AI assistant (no row data). */
export function summarizeSnapshot(s: SchemaSnapshot, filter?: string[]): string {
  const lines: string[] = [];
  lines.push(`PostgreSQL ${s.serverVersion} — ${s.source} — schemas: ${s.schemas.join(", ") || "(none)"} — taken ${s.takenAt}`);
  const tables = filter?.length
    ? s.tables.filter((t) => filter.includes(t.name) || filter.includes(`${t.schema}.${t.name}`))
    : s.tables;
  if (!tables.length) lines.push("(no tables)");
  for (const t of tables) {
    const rows = t.estimatedRows < 0 ? "rows: unknown" : `~${Math.round(t.estimatedRows).toLocaleString("en-US")} rows`;
    lines.push("");
    lines.push(`TABLE ${t.schema}.${t.name} (${rows}, ${formatBytes(t.totalBytes)}${t.kind === "p" ? ", partitioned" : ""})`);
    for (const c of t.columns) {
      const bits = [c.type, c.nullable ? "NULL" : "NOT NULL"];
      if (c.identity) bits.push(c.identity === "a" ? "IDENTITY ALWAYS" : "IDENTITY");
      if (c.default) bits.push(`DEFAULT ${c.default}`);
      if (c.generated) bits.push(`GENERATED AS (${c.generated})`);
      lines.push(`  - ${c.name}: ${bits.join(" ")}`);
    }
    for (const c of t.constraints) {
      lines.push(`  * ${c.name}: ${c.definition}${c.validated ? "" : " (NOT VALID)"}`);
    }
    for (const i of t.indexes) {
      if (i.constraint) continue;
      lines.push(`  # ${i.definition}${i.valid ? "" : "  -- INVALID"}`);
    }
  }
  if (s.enums.length) {
    lines.push("");
    for (const e of s.enums) lines.push(`ENUM ${e.schema}.${e.name}: ${e.values.join(", ")}`);
  }
  if (s.views.length) {
    lines.push("");
    lines.push(`VIEWS: ${s.views.map((v) => `${v.schema}.${v.name}${v.materialized ? " (materialized)" : ""}`).join(", ")}`);
  }
  if (s.extensions.length) lines.push(`EXTENSIONS: ${s.extensions.join(", ")}`);
  return lines.join("\n");
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  const units = ["B", "kB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}
