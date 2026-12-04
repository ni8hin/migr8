import type { SchemaSnapshot, TableInfo } from "../schema/types.js";
import { qualified, quoteIdent } from "../util/ident.js";

export type SafeChangeKind =
  | "rename_column"
  | "change_column_type"
  | "add_not_null"
  | "add_index"
  | "add_unique"
  | "add_foreign_key"
  | "drop_column"
  | "drop_table"
  | "rename_table";

export interface SafeChangeInput {
  kind: SafeChangeKind;
  table: string;
  schema?: string;
  column?: string;
  newName?: string;
  newType?: string;
  /** Expression converting old values to the new type, using the old column name (e.g. "full_name::text"). */
  using?: string;
  columns?: string[];
  indexName?: string;
  referencesTable?: string;
  referencesColumn?: string;
  onDelete?: string;
  /** Value to backfill NULLs with (add_not_null). SQL expression. */
  backfillValue?: string;
  batchSize?: number;
}

export interface Phase {
  name: string;
  /** "migration" phases run SQL; "deploy" phases are application changes. */
  type: "migration" | "deploy" | "backfill" | "verify";
  description: string;
  sql?: string;
  rollbackSql?: string;
  notes?: string[];
}

export interface SafeChangePlan {
  title: string;
  strategy: string;
  why: string;
  phases: Phase[];
  warnings: string[];
}

function pkColumn(t: TableInfo | undefined): string | null {
  const pk = t?.constraints.find((c) => c.type === "p");
  return pk && pk.columns.length === 1 ? pk.columns[0] : null;
}

function batchedBackfill(tbl: string, pk: string | null, setClause: string, whereNull: string, batch: number): string {
  if (!pk) {
    return `-- No single-column primary key found; backfill with a bounded UPDATE and repeat until 0 rows are updated:\nUPDATE ${tbl} SET ${setClause}\nWHERE ctid IN (SELECT ctid FROM ${tbl} WHERE ${whereNull} LIMIT ${batch});`;
  }
  const p = quoteIdent(pk);
  return `-- Run repeatedly (each in its own transaction) until it reports 0 rows updated:\nUPDATE ${tbl} SET ${setClause}\nWHERE ${p} IN (SELECT ${p} FROM ${tbl} WHERE ${whereNull} LIMIT ${batch});`;
}

export function planSafeChange(input: SafeChangeInput, snapshot?: SchemaSnapshot): SafeChangePlan {
  const schema = input.schema ?? "public";
  const table = snapshot?.tables.find((t) => t.schema === schema && t.name === input.table);
  const tbl = qualified(schema, input.table);
  const warnings: string[] = [];
  const batch = input.batchSize ?? 5000;
  if (snapshot && !table) warnings.push(`Table ${tbl} was not found in ${snapshot.source}; the plan uses the names you gave.`);
  const col = input.column ? table?.columns.find((c) => c.name === input.column) : undefined;
  if (input.column && table && !col && input.kind !== "add_index" && input.kind !== "add_unique") {
    warnings.push(`Column ${input.column} was not found on ${tbl}.`);
  }
  const pk = pkColumn(table);
  const rows = table ? (table.estimatedRows < 0 ? "unknown number of" : `~${Math.round(table.estimatedRows).toLocaleString("en-US")}`) : "unknown number of";
  const need = (v: string | undefined, what: string): string => {
    if (!v) throw new Error(`${what} is required for ${input.kind}.`);
    return v;
  };

  switch (input.kind) {
    case "rename_column": {
      const from = need(input.column, "column");
      const to = need(input.newName, "newName");
      const type = col?.type ?? "<type of " + from + ">";
      if (!col) warnings.push("Column type unknown — replace the <type> placeholder before running.");
      const fn = qualified(schema, `migr8_sync_${input.table}_${to}`);
      const trg = quoteIdent(`migr8_sync_${to}`);
      const f = quoteIdent(from);
      const t = quoteIdent(to);
      return {
        title: `Rename ${tbl}.${from} → ${to} without downtime`,
        strategy: "expand / migrate / contract",
        why: `A direct RENAME breaks every running application version that still uses "${from}". During a rolling deploy, old and new code run side by side, so both names must work at the same time.`,
        phases: [
          {
            name: "1. Expand: add the new column and keep both in sync",
            type: "migration",
            description: `Add "${to}" and a trigger that copies writes between "${from}" and "${to}" so old and new code both see consistent data.`,
            sql: `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${t} ${type};

CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.${t} IS NULL THEN NEW.${t} := NEW.${f}; END IF;
    IF NEW.${f} IS NULL THEN NEW.${f} := NEW.${t}; END IF;
  ELSE
    IF NEW.${t} IS DISTINCT FROM OLD.${t} THEN NEW.${f} := NEW.${t};
    ELSIF NEW.${f} IS DISTINCT FROM OLD.${f} THEN NEW.${t} := NEW.${f};
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ${trg} ON ${tbl};
CREATE TRIGGER ${trg} BEFORE INSERT OR UPDATE ON ${tbl}
  FOR EACH ROW EXECUTE FUNCTION ${fn}();`,
            rollbackSql: `DROP TRIGGER IF EXISTS ${trg} ON ${tbl};\nDROP FUNCTION IF EXISTS ${fn}();\nALTER TABLE ${tbl} DROP COLUMN IF EXISTS ${t};`,
            notes: col && !col.nullable ? [`"${from}" is NOT NULL; add NOT NULL to "${to}" after the backfill using a validated CHECK constraint.`] : undefined,
          },
          {
            name: "2. Backfill existing rows",
            type: "backfill",
            description: `Copy "${from}" into "${to}" for the ${rows} existing rows in small batches to avoid long locks.`,
            sql: batchedBackfill(tbl, pk, `${t} = ${f}`, `${t} IS NULL AND ${f} IS NOT NULL`, batch),
          },
          {
            name: "3. Deploy application code that uses the new name",
            type: "deploy",
            description: `Switch reads and writes to "${to}" (Prisma: rename the field, or keep the field name with @map("${to}"); Drizzle: update the column name in schema.ts). Old instances keep working through the trigger.`,
          },
          {
            name: "4. Verify",
            type: "verify",
            description: "Confirm no running code references the old column and the data matches.",
            sql: `SELECT count(*) AS mismatched FROM ${tbl} WHERE ${t} IS DISTINCT FROM ${f};`,
          },
          {
            name: "5. Contract: remove the old column (separate, later migration)",
            type: "migration",
            description: `Once every deployed version uses "${to}", drop the trigger and the old column.`,
            sql: `DROP TRIGGER IF EXISTS ${trg} ON ${tbl};\nDROP FUNCTION IF EXISTS ${fn}();\nALTER TABLE ${tbl} DROP COLUMN ${f};`,
            rollbackSql: `ALTER TABLE ${tbl} ADD COLUMN ${f} ${type};\nUPDATE ${tbl} SET ${f} = ${t};`,
            notes: ["This phase permanently removes the old column. Run it only after the deploy is complete everywhere."],
          },
        ],
        warnings,
      };
    }

    case "change_column_type": {
      const c = need(input.column, "column");
      const newType = need(input.newType, "newType");
      const tmp = `${c}_new`;
      const f = quoteIdent(c);
      const t = quoteIdent(tmp);
      const using = input.using ?? `${f}::${newType}`;
      const fn = qualified(schema, `migr8_sync_${input.table}_${tmp}`);
      const trg = quoteIdent(`migr8_sync_${tmp}`);
      return {
        title: `Change ${tbl}.${c} to ${newType} without a blocking rewrite`,
        strategy: "expand / migrate / contract with a shadow column",
        why: `ALTER COLUMN ... TYPE rewrites the table (${rows} rows) under an ACCESS EXCLUSIVE lock, blocking all reads and writes for the whole rewrite.`,
        phases: [
          {
            name: "1. Expand: add a column with the new type and sync writes",
            type: "migration",
            description: `Add "${tmp}" (${newType}) and a trigger that fills it on every insert/update.`,
            sql: `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${t} ${newType};

CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.${t} := ${using.split(f).join(`NEW.${f}`)};
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ${trg} ON ${tbl};
CREATE TRIGGER ${trg} BEFORE INSERT OR UPDATE ON ${tbl}
  FOR EACH ROW EXECUTE FUNCTION ${fn}();`,
            rollbackSql: `DROP TRIGGER IF EXISTS ${trg} ON ${tbl};\nDROP FUNCTION IF EXISTS ${fn}();\nALTER TABLE ${tbl} DROP COLUMN IF EXISTS ${t};`,
          },
          {
            name: "2. Backfill",
            type: "backfill",
            description: "Convert existing values in batches. A cast error here shows bad data before anything is switched.",
            sql: batchedBackfill(tbl, pk, `${t} = ${using}`, `${t} IS NULL AND ${f} IS NOT NULL`, batch),
          },
          {
            name: "3. Swap the columns (short transaction)",
            type: "migration",
            description: "Rename inside one quick transaction so the application sees the new type under the original name.",
            sql: `SET lock_timeout = '3s';\nDROP TRIGGER IF EXISTS ${trg} ON ${tbl};\nDROP FUNCTION IF EXISTS ${fn}();\nALTER TABLE ${tbl} RENAME COLUMN ${f} TO ${quoteIdent(`${c}_old`)};\nALTER TABLE ${tbl} RENAME COLUMN ${t} TO ${f};`,
            rollbackSql: `ALTER TABLE ${tbl} RENAME COLUMN ${f} TO ${t};\nALTER TABLE ${tbl} RENAME COLUMN ${quoteIdent(`${c}_old`)} TO ${f};`,
            notes: [
              "Recreate indexes, constraints and defaults that existed on the old column on the new one (CREATE INDEX CONCURRENTLY before the swap).",
              "If application code must handle both types, deploy that first.",
            ],
          },
          {
            name: "4. Contract: drop the old column (later)",
            type: "migration",
            description: "After verifying, remove the old column.",
            sql: `ALTER TABLE ${tbl} DROP COLUMN ${quoteIdent(`${c}_old`)};`,
          },
        ],
        warnings,
      };
    }

    case "add_not_null": {
      const c = need(input.column, "column");
      const f = quoteIdent(c);
      const cn = quoteIdent(`${input.table}_${c}_not_null`);
      return {
        title: `Make ${tbl}.${c} NOT NULL safely`,
        strategy: "backfill + NOT VALID check + validate",
        why: `SET NOT NULL scans all ${rows} rows under an ACCESS EXCLUSIVE lock. A validated CHECK constraint lets PostgreSQL 12+ skip that scan.`,
        phases: [
          {
            name: "1. Deploy code that always writes a value",
            type: "deploy",
            description: `Make sure no code path inserts or updates ${c} to NULL.`,
          },
          ...(input.backfillValue
            ? [
                {
                  name: "2. Backfill NULLs",
                  type: "backfill" as const,
                  description: "Fill existing NULLs in batches.",
                  sql: batchedBackfill(tbl, pk, `${f} = ${input.backfillValue}`, `${f} IS NULL`, batch),
                },
              ]
            : [
                {
                  name: "2. Find NULLs",
                  type: "verify" as const,
                  description: "Count NULLs; they must be fixed before step 3 (pass backfillValue to generate a backfill).",
                  sql: `SELECT count(*) FROM ${tbl} WHERE ${f} IS NULL;`,
                },
              ]),
          {
            name: "3. Add the constraint without scanning, then validate",
            type: "migration",
            description: "NOT VALID is instant; VALIDATE scans without blocking writes (SHARE UPDATE EXCLUSIVE).",
            sql: `ALTER TABLE ${tbl} ADD CONSTRAINT ${cn} CHECK (${f} IS NOT NULL) NOT VALID;\nALTER TABLE ${tbl} VALIDATE CONSTRAINT ${cn};`,
            rollbackSql: `ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${cn};`,
          },
          {
            name: "4. Set NOT NULL (no scan) and drop the helper constraint",
            type: "migration",
            description: "PostgreSQL 12+ uses the validated CHECK to skip the full-table scan.",
            sql: `ALTER TABLE ${tbl} ALTER COLUMN ${f} SET NOT NULL;\nALTER TABLE ${tbl} DROP CONSTRAINT ${cn};`,
            rollbackSql: `ALTER TABLE ${tbl} ALTER COLUMN ${f} DROP NOT NULL;`,
          },
        ],
        warnings,
      };
    }

    case "add_index":
    case "add_unique": {
      const cols = input.columns?.length ? input.columns : input.column ? [input.column] : [];
      if (!cols.length) throw new Error("columns (or column) is required.");
      const unique = input.kind === "add_unique";
      const name = input.indexName ?? `${input.table}_${cols.join("_")}_${unique ? "key" : "idx"}`;
      const idx = qualified(schema, name);
      const phases: Phase[] = [];
      if (unique) {
        phases.push({
          name: "1. Check for duplicates",
          type: "verify",
          description: "A unique index fails if duplicates exist.",
          sql: `SELECT ${cols.map(quoteIdent).join(", ")}, count(*) FROM ${tbl} GROUP BY ${cols.map(quoteIdent).join(", ")} HAVING count(*) > 1 LIMIT 20;`,
        });
      }
      phases.push({
        name: `${unique ? "2" : "1"}. Build the index concurrently (own migration, no transaction)`,
        type: "migration",
        description: "CONCURRENTLY does not block writes. It cannot run inside a transaction block.",
        sql: `CREATE ${unique ? "UNIQUE " : ""}INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(name)} ON ${tbl} (${cols.map(quoteIdent).join(", ")});`,
        rollbackSql: `DROP INDEX CONCURRENTLY IF EXISTS ${idx};`,
        notes: [
          `If it fails, an INVALID index is left behind: DROP INDEX CONCURRENTLY IF EXISTS ${idx}; then retry.`,
          "Prisma/Drizzle/Supabase: put this statement alone in its own migration file. A multi-statement file is sent as one implicit transaction, where CONCURRENTLY is not allowed.",
        ],
      });
      if (unique) {
        phases.push({
          name: "3. Attach it as a constraint (optional, instant)",
          type: "migration",
          description: "Turns the index into a UNIQUE constraint without rebuilding it (needed for foreign keys / ON CONFLICT ON CONSTRAINT).",
          sql: `ALTER TABLE ${tbl} ADD CONSTRAINT ${quoteIdent(name)} UNIQUE USING INDEX ${quoteIdent(name)};`,
          rollbackSql: `ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${quoteIdent(name)};`,
        });
      }
      return {
        title: `${unique ? "Add a unique constraint" : "Add an index"} on ${tbl} (${cols.join(", ")}) without blocking writes`,
        strategy: "CREATE INDEX CONCURRENTLY",
        why: `A plain CREATE INDEX blocks every insert, update and delete on ${tbl} (${rows} rows) until the build finishes.`,
        phases,
        warnings,
      };
    }

    case "add_foreign_key": {
      const c = need(input.column, "column");
      const refTable = need(input.referencesTable, "referencesTable");
      const refCol = input.referencesColumn ?? "id";
      const ref = refTable.includes(".") ? refTable.split(".").map(quoteIdent).join(".") : qualified(schema, refTable);
      const cn = quoteIdent(`${input.table}_${c}_fkey`);
      return {
        title: `Add foreign key ${tbl}.${c} → ${refTable}.${refCol} safely`,
        strategy: "NOT VALID + VALIDATE",
        why: "Adding a validated foreign key blocks writes on both tables while every existing row is checked.",
        phases: [
          {
            name: "1. Index the referencing column (recommended)",
            type: "migration",
            description: "Without it, deletes on the parent table scan the child table.",
            sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(`${input.table}_${c}_idx`)} ON ${tbl} (${quoteIdent(c)});`,
            rollbackSql: `DROP INDEX CONCURRENTLY IF EXISTS ${qualified(schema, `${input.table}_${c}_idx`)};`,
          },
          {
            name: "2. Find orphans",
            type: "verify",
            description: "Rows pointing at missing parents make VALIDATE fail.",
            sql: `SELECT count(*) FROM ${tbl} c WHERE c.${quoteIdent(c)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${ref} p WHERE p.${quoteIdent(refCol)} = c.${quoteIdent(c)});`,
          },
          {
            name: "3. Add the constraint as NOT VALID, then validate",
            type: "migration",
            description: "NOT VALID only takes a brief lock; VALIDATE does not block writes.",
            sql: `ALTER TABLE ${tbl} ADD CONSTRAINT ${cn} FOREIGN KEY (${quoteIdent(c)}) REFERENCES ${ref} (${quoteIdent(refCol)})${input.onDelete ? ` ON DELETE ${input.onDelete}` : ""} NOT VALID;\nALTER TABLE ${tbl} VALIDATE CONSTRAINT ${cn};`,
            rollbackSql: `ALTER TABLE ${tbl} DROP CONSTRAINT IF EXISTS ${cn};`,
          },
        ],
        warnings,
      };
    }

    case "drop_column": {
      const c = need(input.column, "column");
      const backup = quoteIdent(`_backup_${input.table}_${c}`);
      const keyCols = pk ? `${quoteIdent(pk)}, ` : "";
      return {
        title: `Drop ${tbl}.${c} safely`,
        strategy: "stop using → back up → drop",
        why: "Dropping a column deletes its data permanently and breaks any running code (or ORM) that still selects it.",
        phases: [
          {
            name: "1. Deploy code that no longer uses the column",
            type: "deploy",
            description: "Prisma: remove the field from schema.prisma (or mark it @ignore). Drizzle: remove it from schema.ts. Make sure no raw SQL references it.",
          },
          {
            name: "2. Back up the values",
            type: "migration",
            description: "Keep a copy until you are sure the data is not needed.",
            sql: `CREATE TABLE ${backup} AS SELECT ${keyCols}${quoteIdent(c)} FROM ${tbl};`,
            rollbackSql: `DROP TABLE IF EXISTS ${backup};`,
          },
          {
            name: "3. Drop the column (later migration)",
            type: "migration",
            description: "Catalog-only change; the space is reclaimed gradually.",
            sql: `ALTER TABLE ${tbl} DROP COLUMN ${quoteIdent(c)};`,
            rollbackSql: col
              ? `ALTER TABLE ${tbl} ADD COLUMN ${quoteIdent(c)} ${col.type};${pk ? `\nUPDATE ${tbl} t SET ${quoteIdent(c)} = b.${quoteIdent(c)} FROM ${backup} b WHERE b.${quoteIdent(pk)} = t.${quoteIdent(pk)};` : ""}`
              : undefined,
          },
        ],
        warnings,
      };
    }

    case "drop_table": {
      const dep = quoteIdent(`_deprecated_${input.table}`);
      return {
        title: `Drop ${tbl} safely`,
        strategy: "stop using → rename → drop later",
        why: "DROP TABLE permanently deletes all rows and breaks any code that still queries it.",
        phases: [
          { name: "1. Deploy code that no longer uses the table", type: "deploy", description: "Remove models/queries for the table." },
          {
            name: "2. Rename instead of dropping",
            type: "migration",
            description: "Anything still using the table fails loudly but the data is intact and the rename is instantly reversible.",
            sql: `ALTER TABLE ${tbl} RENAME TO ${dep};`,
            rollbackSql: `ALTER TABLE ${qualified(schema, `_deprecated_${input.table}`)} RENAME TO ${quoteIdent(input.table)};`,
          },
          {
            name: "3. Drop after a safe period (backup first)",
            type: "migration",
            description: "Take a backup (pg_dump -t) and drop it.",
            sql: `DROP TABLE ${qualified(schema, `_deprecated_${input.table}`)};`,
          },
        ],
        warnings,
      };
    }

    case "rename_table": {
      const to = need(input.newName, "newName");
      return {
        title: `Rename ${tbl} → ${to} without downtime`,
        strategy: "rename + compatibility view",
        why: "Running code that uses the old table name fails immediately after a rename.",
        phases: [
          {
            name: "1. Rename and leave a compatibility view",
            type: "migration",
            description: "Simple single-table views are automatically updatable, so old code keeps reading and writing through the view.",
            sql: `ALTER TABLE ${tbl} RENAME TO ${quoteIdent(to)};\nCREATE VIEW ${tbl} AS SELECT * FROM ${qualified(schema, to)};`,
            rollbackSql: `DROP VIEW IF EXISTS ${tbl};\nALTER TABLE ${qualified(schema, to)} RENAME TO ${quoteIdent(input.table)};`,
          },
          { name: "2. Deploy code that uses the new name", type: "deploy", description: "Prisma: @@map or rename the model; Drizzle: update pgTable name." },
          {
            name: "3. Drop the compatibility view (later)",
            type: "migration",
            description: "Once nothing uses the old name.",
            sql: `DROP VIEW ${tbl};`,
          },
        ],
        warnings,
      };
    }
  }
}

export function renderSafePlan(p: SafeChangePlan): string {
  const lines = [`# ${p.title}`, ``, `Strategy: ${p.strategy}`, `Why: ${p.why}`];
  for (const w of p.warnings) lines.push(`⚠️ ${w}`);
  for (const ph of p.phases) {
    lines.push("", `## ${ph.name}  [${ph.type}]`, ph.description);
    if (ph.sql) lines.push("```sql", ph.sql, "```");
    if (ph.rollbackSql) lines.push("Rollback:", "```sql", ph.rollbackSql, "```");
    for (const n of ph.notes ?? []) lines.push(`- ${n}`);
  }
  return lines.join("\n");
}
