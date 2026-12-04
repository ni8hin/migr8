import type { SchemaSnapshot, TableInfo } from "./types.js";

export type DriftKind =
  | "table_missing"
  | "table_extra"
  | "column_missing"
  | "column_extra"
  | "column_type"
  | "column_nullability"
  | "column_default"
  | "constraint_missing"
  | "constraint_extra"
  | "constraint_definition"
  | "constraint_not_validated"
  | "index_missing"
  | "index_extra"
  | "index_definition"
  | "index_invalid"
  | "enum_missing"
  | "enum_extra"
  | "enum_values"
  | "extension_missing"
  | "extension_extra";

export interface DriftItem {
  kind: DriftKind;
  /** "schema.table" or object name. */
  object: string;
  detail: string;
  source?: string;
  target?: string;
}

export interface SchemaDiff {
  sourceLabel: string;
  targetLabel: string;
  identical: boolean;
  items: DriftItem[];
  /** Counts per category for quick reading. */
  summary: Record<string, number>;
}

/** Normalise index definitions so equivalent indexes on differently named schemas compare equal. */
function normIndexDef(def: string): string {
  return def
    .replace(/^CREATE (UNIQUE )?INDEX \S+ ON (ONLY )?/i, "CREATE $1INDEX ON ")
    .replace(/\s+/g, " ")
    .trim();
}

function normDefault(d: string | null): string {
  if (d === null) return "";
  return d.replace(/\s+/g, " ").replace(/^\((.*)\)$/, "$1").trim();
}

/** Defaults like nextval('users_id_seq'::regclass) differ only by sequence naming between environments. */
function equivalentDefault(a: string | null, b: string | null): boolean {
  const na = normDefault(a);
  const nb = normDefault(b);
  if (na === nb) return true;
  const seq = /^nextval\('.*'::regclass\)$/;
  return seq.test(na) && seq.test(nb);
}

function key(t: TableInfo): string {
  return `${t.schema}.${t.name}`;
}

/**
 * Compare two snapshots. "missing" means present in source but not in target;
 * "extra" means present in target but not in source. Treat source as the expected
 * state (e.g. development or the migration files) and target as the environment being checked.
 */
export function diffSnapshots(source: SchemaSnapshot, target: SchemaSnapshot, options: { tables?: string[] } = {}): SchemaDiff {
  const items: DriftItem[] = [];
  const restrict = options.tables?.length ? new Set(options.tables.map((t) => (t.includes(".") ? t : `public.${t}`))) : null;
  const inScope = (k: string) => !restrict || restrict.has(k);
  const srcTables = new Map(source.tables.map((t) => [key(t), t]));
  const tgtTables = new Map(target.tables.map((t) => [key(t), t]));

  for (const [k, st] of srcTables) {
    if (!inScope(k)) continue;
    const tt = tgtTables.get(k);
    if (!tt) {
      items.push({ kind: "table_missing", object: k, detail: `Table ${k} exists in ${source.source} but not in ${target.source}.` });
      continue;
    }
    const tCols = new Map(tt.columns.map((c) => [c.name, c]));
    const sCols = new Map(st.columns.map((c) => [c.name, c]));
    for (const sc of st.columns) {
      const tc = tCols.get(sc.name);
      if (!tc) {
        items.push({ kind: "column_missing", object: `${k}.${sc.name}`, detail: `Column ${k}.${sc.name} (${sc.type}) is missing in ${target.source}.`, source: sc.type });
        continue;
      }
      if (sc.type !== tc.type) {
        items.push({ kind: "column_type", object: `${k}.${sc.name}`, detail: `Type differs: ${sc.type} vs ${tc.type}.`, source: sc.type, target: tc.type });
      }
      if (sc.nullable !== tc.nullable) {
        items.push({
          kind: "column_nullability",
          object: `${k}.${sc.name}`,
          detail: `Nullability differs: ${sc.nullable ? "NULL" : "NOT NULL"} vs ${tc.nullable ? "NULL" : "NOT NULL"}.`,
          source: sc.nullable ? "NULL" : "NOT NULL",
          target: tc.nullable ? "NULL" : "NOT NULL",
        });
      }
      if (!equivalentDefault(sc.default, tc.default) || (sc.identity || "") !== (tc.identity || "") || (sc.generated ?? "") !== (tc.generated ?? "")) {
        items.push({
          kind: "column_default",
          object: `${k}.${sc.name}`,
          detail: `Default/identity differs: ${describeDefault(sc)} vs ${describeDefault(tc)}.`,
          source: describeDefault(sc),
          target: describeDefault(tc),
        });
      }
    }
    for (const tc of tt.columns) {
      if (!sCols.has(tc.name)) {
        items.push({ kind: "column_extra", object: `${k}.${tc.name}`, detail: `Column ${k}.${tc.name} (${tc.type}) exists only in ${target.source}.`, target: tc.type });
      }
    }

    // Constraints: match by name first, then by definition (auto-generated names may differ).
    const tCons = new Map(tt.constraints.map((c) => [c.name, c]));
    const tConDefs = new Map(tt.constraints.map((c) => [`${c.type}:${c.definition}`, c]));
    const matchedTarget = new Set<string>();
    for (const sc of st.constraints) {
      const byName = tCons.get(sc.name);
      const byDef = tConDefs.get(`${sc.type}:${sc.definition}`);
      if (byName) {
        matchedTarget.add(byName.name);
        if (byName.definition !== sc.definition) {
          items.push({ kind: "constraint_definition", object: `${k}.${sc.name}`, detail: `Constraint ${sc.name} differs: ${sc.definition} vs ${byName.definition}.`, source: sc.definition, target: byName.definition });
        } else if (sc.validated && !byName.validated) {
          items.push({ kind: "constraint_not_validated", object: `${k}.${sc.name}`, detail: `Constraint ${sc.name} is NOT VALID in ${target.source}.` });
        }
      } else if (byDef && !matchedTarget.has(byDef.name)) {
        matchedTarget.add(byDef.name);
      } else {
        items.push({ kind: "constraint_missing", object: `${k}.${sc.name}`, detail: `Constraint ${sc.name} (${sc.definition}) is missing in ${target.source}.`, source: sc.definition });
      }
    }
    for (const tc of tt.constraints) {
      if (matchedTarget.has(tc.name)) continue;
      items.push({ kind: "constraint_extra", object: `${k}.${tc.name}`, detail: `Constraint ${tc.name} (${tc.definition}) exists only in ${target.source}.`, target: tc.definition });
    }

    // Indexes (constraint-backed indexes are covered by constraints)
    const sIdx = st.indexes.filter((i) => !i.constraint);
    const tIdx = tt.indexes.filter((i) => !i.constraint);
    const tIdxByName = new Map(tIdx.map((i) => [i.name, i]));
    const tIdxByDef = new Map(tIdx.map((i) => [normIndexDef(i.definition), i]));
    const matchedIdx = new Set<string>();
    for (const si of sIdx) {
      const byName = tIdxByName.get(si.name);
      const byDef = tIdxByDef.get(normIndexDef(si.definition));
      if (byName) {
        matchedIdx.add(byName.name);
        if (normIndexDef(byName.definition) !== normIndexDef(si.definition)) {
          items.push({ kind: "index_definition", object: `${k}.${si.name}`, detail: `Index ${si.name} differs: ${si.definition} vs ${byName.definition}.`, source: si.definition, target: byName.definition });
        }
        if (!byName.valid) items.push({ kind: "index_invalid", object: `${k}.${si.name}`, detail: `Index ${si.name} is INVALID in ${target.source} (a failed CREATE INDEX CONCURRENTLY). Drop and recreate it.` });
      } else if (byDef && !matchedIdx.has(byDef.name)) {
        matchedIdx.add(byDef.name);
      } else {
        items.push({ kind: "index_missing", object: `${k}.${si.name}`, detail: `Index ${si.name} is missing in ${target.source}: ${si.definition}`, source: si.definition });
      }
    }
    for (const ti of tIdx) {
      if (!matchedIdx.has(ti.name)) {
        items.push({ kind: "index_extra", object: `${k}.${ti.name}`, detail: `Index ${ti.name} exists only in ${target.source}: ${ti.definition}`, target: ti.definition });
      }
      if (matchedIdx.has(ti.name) && !ti.valid && !items.some((i) => i.kind === "index_invalid" && i.object === `${k}.${ti.name}`)) {
        items.push({ kind: "index_invalid", object: `${k}.${ti.name}`, detail: `Index ${ti.name} is INVALID in ${target.source}.` });
      }
    }
  }
  for (const [k] of tgtTables) {
    if (!inScope(k)) continue;
    if (!srcTables.has(k)) items.push({ kind: "table_extra", object: k, detail: `Table ${k} exists only in ${target.source}.` });
  }

  if (!restrict) {
    const sEnums = new Map(source.enums.map((e) => [`${e.schema}.${e.name}`, e]));
    const tEnums = new Map(target.enums.map((e) => [`${e.schema}.${e.name}`, e]));
    for (const [k, se] of sEnums) {
      const te = tEnums.get(k);
      if (!te) items.push({ kind: "enum_missing", object: k, detail: `Enum ${k} is missing in ${target.source}.` });
      else if (se.values.join("\u0000") !== te.values.join("\u0000")) {
        items.push({ kind: "enum_values", object: k, detail: `Enum ${k} values differ: [${se.values.join(", ")}] vs [${te.values.join(", ")}].` });
      }
    }
    for (const [k] of tEnums) if (!sEnums.has(k)) items.push({ kind: "enum_extra", object: k, detail: `Enum ${k} exists only in ${target.source}.` });

    const sExt = new Set(source.extensions);
    const tExt = new Set(target.extensions);
    for (const e of sExt) if (!tExt.has(e)) items.push({ kind: "extension_missing", object: e, detail: `Extension ${e} is not installed in ${target.source}.` });
    for (const e of tExt) if (!sExt.has(e)) items.push({ kind: "extension_extra", object: e, detail: `Extension ${e} is installed only in ${target.source}.` });
  }

  const summary: Record<string, number> = {};
  for (const i of items) summary[i.kind] = (summary[i.kind] ?? 0) + 1;
  return { sourceLabel: source.source, targetLabel: target.source, identical: items.length === 0, items, summary };
}

function describeDefault(c: { default: string | null; identity: string; generated: string | null }): string {
  if (c.generated) return `GENERATED (${c.generated})`;
  if (c.identity === "a") return "IDENTITY ALWAYS";
  if (c.identity === "d") return "IDENTITY BY DEFAULT";
  return c.default ?? "none";
}

export function renderDiff(d: SchemaDiff): string {
  if (d.identical) return `✅ No drift: ${d.sourceLabel} and ${d.targetLabel} have identical schemas (within the compared scope).`;
  const groups: Record<string, string> = {
    table: "Tables",
    column: "Columns",
    constraint: "Constraints",
    index: "Indexes",
    enum: "Enums",
    extension: "Extensions",
  };
  const lines = [`⚠️ ${d.items.length} difference(s) between ${d.sourceLabel} (source) and ${d.targetLabel} (target):`];
  for (const [prefix, title] of Object.entries(groups)) {
    const its = d.items.filter((i) => i.kind.startsWith(prefix));
    if (!its.length) continue;
    lines.push("", `${title}:`);
    for (const i of its) lines.push(`  - [${i.kind}] ${i.detail}`);
  }
  return lines.join("\n");
}
