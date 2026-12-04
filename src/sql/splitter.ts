import { tokenize } from "./tokenizer.js";

export interface SqlStatement {
  /** Zero-based index in the migration. */
  index: number;
  /** Statement text without the trailing semicolon, trimmed. */
  sql: string;
  /** 1-based line number where the statement starts. */
  line: number;
}

/**
 * Split a migration script into statements. Semicolons inside strings,
 * dollar-quoted bodies, quoted identifiers and comments are ignored.
 * Comment-only fragments are dropped.
 */
export function splitStatements(script: string): SqlStatement[] {
  const tokens = tokenize(script, true);
  const out: SqlStatement[] = [];
  let segStart: number | null = null;
  let segEnd = 0;
  let hasCode = false;

  // BEGIN ATOMIC ... END bodies (SQL-standard function bodies) contain semicolons.
  // They are only recognised inside CREATE [OR REPLACE] FUNCTION/PROCEDURE statements.
  let atomicDepth = 0;
  let segFirstWord = "";
  let segIsRoutine = false;

  const flush = () => {
    if (segStart !== null && hasCode) {
      const raw = script.slice(segStart, segEnd);
      const sql = raw.trim();
      if (sql.length > 0) {
        const lead = raw.length - raw.trimStart().length;
        const line = script.slice(0, segStart + lead).split("\n").length;
        out.push({ index: out.length, sql, line });
      }
    }
    segStart = null;
    hasCode = false;
    segFirstWord = "";
    segIsRoutine = false;
    atomicDepth = 0;
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type === "semicolon" && atomicDepth === 0) {
      flush();
      continue;
    }
    if (t.type === "comment") {
      // comments before the first code token are not part of the statement
      if (segStart !== null) segEnd = t.end;
      continue;
    }
    if (!hasCode && t.type === "word") segFirstWord = t.value;
    if (segFirstWord === "CREATE" && t.type === "word" && (t.value === "FUNCTION" || t.value === "PROCEDURE")) segIsRoutine = true;
    if (segIsRoutine && t.type === "word" && t.value === "ATOMIC" && tokens[k - 1]?.value === "BEGIN") atomicDepth++;
    if (t.type === "word" && t.value === "END" && atomicDepth > 0) {
      const next = tokens[k + 1];
      if (!next || next.type === "semicolon") atomicDepth--;
    }
    if (segStart === null) segStart = t.start;
    segEnd = t.end;
    hasCode = true;
  }
  flush();
  return out;
}
