export type RiskLevel = "low" | "medium" | "high" | "critical";

export const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export function maxRisk(...levels: RiskLevel[]): RiskLevel {
  let best: RiskLevel = "low";
  for (const l of levels) if (RISK_ORDER[l] > RISK_ORDER[best]) best = l;
  return best;
}

export interface Finding {
  /** Statement index (0-based) or -1 for migration-wide findings. */
  statement: number;
  code: string;
  risk: RiskLevel;
  title: string;
  why: string;
  /** Lock taken, e.g. "ACCESS EXCLUSIVE on public.users". */
  lock?: string;
  dataLoss?: boolean;
  /** Running application versions are likely to break. */
  breaksRunningApp?: boolean;
  /** The statement will error out against the target schema. */
  willFail?: boolean;
  saferAlternative?: string;
  saferSql?: string;
}

export interface StatementReport {
  index: number;
  line: number;
  sql: string;
  kind: string;
  risk: RiskLevel;
  transactional: boolean;
  findings: Finding[];
}

export interface RollbackPlan {
  /** Statements to run, in order, to undo the migration's structure. */
  sql: string[];
  /** full: structure fully restorable; partial: some steps lossy/manual; none: nothing reversible. */
  reversibility: "full" | "partial" | "none";
  warnings: string[];
}

export interface DataCheck {
  statement: number;
  description: string;
  query: string;
  /** Result once executed against a live database. */
  result?: number;
  failed?: boolean;
  message?: string;
}

export interface AnalysisResult {
  overallRisk: RiskLevel;
  statementCount: number;
  statements: StatementReport[];
  findings: Finding[];
  rollback: RollbackPlan;
  /** True when every statement can run inside a single transaction. */
  transactional: boolean;
  nonTransactionalStatements: number[];
  /** Statements Migr8 removes before execution (BEGIN/COMMIT). */
  strippedStatements: number[];
  /** Live data queries that predict failures (null counts, duplicates, orphans). */
  dataChecks: DataCheck[];
  usedSnapshot: boolean;
  summary: string;
}
