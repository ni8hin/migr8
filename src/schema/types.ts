export interface ColumnInfo {
  name: string;
  /** format_type() output, e.g. "character varying(255)". */
  type: string;
  nullable: boolean;
  default: string | null;
  /** "" | "a" (ALWAYS) | "d" (BY DEFAULT) */
  identity: string;
  /** Expression for STORED generated columns, otherwise null. */
  generated: string | null;
  position: number;
}

export type ConstraintType = "p" | "u" | "f" | "c" | "x" | "t" | "n";

export interface ConstraintInfo {
  name: string;
  /** p=primary key, u=unique, f=foreign key, c=check, x=exclusion */
  type: ConstraintType;
  definition: string;
  columns: string[];
  validated: boolean;
  /** For foreign keys: referenced "schema.table". */
  references?: string;
}

export interface IndexInfo {
  name: string;
  definition: string;
  unique: boolean;
  primary: boolean;
  valid: boolean;
  /** Constraint that owns this index (PK / UNIQUE / EXCLUDE), if any. */
  constraint: string | null;
  columns: string[];
}

export interface TableInfo {
  schema: string;
  name: string;
  /** "r" table, "p" partitioned table */
  kind: string;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  indexes: IndexInfo[];
  /** Planner estimate from pg_class.reltuples; -1 when never analysed. */
  estimatedRows: number;
  totalBytes: number;
}

export interface EnumInfo {
  schema: string;
  name: string;
  values: string[];
}

export interface SequenceInfo {
  schema: string;
  name: string;
}

export interface ViewInfo {
  schema: string;
  name: string;
  materialized: boolean;
  /** pg_get_viewdef() output (used to replay views in the shadow database). */
  definition?: string;
}

export interface SchemaSnapshot {
  /** Format version of this JSON. */
  migr8: 1;
  takenAt: string;
  source: string;
  dialect: "postgres";
  serverVersion: string;
  serverVersionNum: number;
  schemas: string[];
  tables: TableInfo[];
  enums: EnumInfo[];
  sequences: SequenceInfo[];
  views: ViewInfo[];
  extensions: string[];
}

export function findTable(snapshot: SchemaSnapshot | undefined, schema: string, name: string): TableInfo | undefined {
  return snapshot?.tables.find((t) => t.schema === schema && t.name === name);
}
