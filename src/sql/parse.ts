import { tokenize, type Token } from "./tokenizer.js";

/**
 * Lightweight structural parser for PostgreSQL migration statements.
 * It recognises the DDL/DML shapes that matter for migration safety and
 * falls back to { kind: "unknown" } rather than failing.
 */

export interface QName {
  schema?: string;
  name: string;
}

export type ConstraintKind = "primary" | "unique" | "check" | "foreign" | "exclude" | "not_null" | "unknown";

export type AlterAction =
  | {
      kind: "add_column";
      column: string;
      type: string;
      ifNotExists: boolean;
      notNull: boolean;
      default: string | null;
      volatileDefault: boolean;
      identity: boolean;
      generated: boolean;
      primaryKey: boolean;
      unique: boolean;
      references: QName | null;
      check: boolean;
      text: string;
    }
  | { kind: "drop_column"; column: string; ifExists: boolean; cascade: boolean; text: string }
  | { kind: "alter_column_type"; column: string; type: string; using: string | null; text: string }
  | { kind: "set_not_null"; column: string; text: string }
  | { kind: "drop_not_null"; column: string; text: string }
  | { kind: "set_default"; column: string; expr: string; text: string }
  | { kind: "drop_default"; column: string; text: string }
  | { kind: "add_identity"; column: string; text: string }
  | {
      kind: "add_constraint";
      name: string | null;
      ctype: ConstraintKind;
      notValid: boolean;
      usingIndex: string | null;
      columns: string[];
      references: QName | null;
      text: string;
    }
  | { kind: "drop_constraint"; name: string; ifExists: boolean; cascade: boolean; text: string }
  | { kind: "validate_constraint"; name: string; text: string }
  | { kind: "rename_column"; from: string; to: string; text: string }
  | { kind: "rename_table"; to: string; text: string }
  | { kind: "rename_constraint"; from: string; to: string; text: string }
  | { kind: "set_schema"; schema: string; text: string }
  | { kind: "set_logged"; logged: boolean; text: string }
  | { kind: "other"; text: string };

export type ParsedStatement =
  | { kind: "alter_table"; table: QName; ifExists: boolean; actions: AlterAction[] }
  | { kind: "create_table"; table: QName; ifNotExists: boolean; asSelect: boolean; columns: string[]; partitionOf: boolean }
  | { kind: "drop_table"; tables: QName[]; ifExists: boolean; cascade: boolean }
  | {
      kind: "create_index";
      name: string | null;
      table: QName;
      unique: boolean;
      concurrently: boolean;
      ifNotExists: boolean;
      columns: string[];
      partial: boolean;
    }
  | { kind: "drop_index"; names: QName[]; concurrently: boolean; ifExists: boolean; cascade: boolean }
  | { kind: "alter_index"; name: QName; renameTo: string | null }
  | { kind: "reindex"; concurrently: boolean }
  | { kind: "create_enum"; name: QName; values: string[] }
  | { kind: "alter_type_add_value"; name: QName; value: string }
  | { kind: "alter_type_rename_value"; name: QName; from: string; to: string }
  | { kind: "alter_type_other"; name: QName }
  | { kind: "drop_type"; names: QName[]; cascade: boolean; ifExists: boolean }
  | { kind: "truncate"; tables: QName[]; cascade: boolean }
  | { kind: "delete"; table: QName; hasWhere: boolean }
  | { kind: "update"; table: QName; hasWhere: boolean }
  | { kind: "insert"; table: QName }
  | { kind: "transaction_control"; verb: string }
  | { kind: "create_other"; object: string; name: QName | null; orReplace: boolean }
  | { kind: "drop_other"; object: string; names: QName[]; cascade: boolean; ifExists: boolean }
  | { kind: "alter_other"; object: string }
  | { kind: "maintenance"; verb: string; full: boolean }
  | { kind: "lock"; tables: QName[]; mode: string }
  | { kind: "set"; text: string }
  | { kind: "comment" }
  | { kind: "grant" }
  | { kind: "select" }
  | { kind: "do_block" }
  | { kind: "unknown"; firstWord: string };

const VOLATILE_FUNCS = [
  "RANDOM",
  "GEN_RANDOM_UUID",
  "UUID_GENERATE_V1",
  "UUID_GENERATE_V1MC",
  "UUID_GENERATE_V4",
  "UUIDV7",
  "UUID_GENERATE_V7",
  "CLOCK_TIMESTAMP",
  "TIMEOFDAY",
  "NEXTVAL",
  "TXID_CURRENT",
  "GEN_RANDOM_BYTES",
  "SETSEED",
];

const COLUMN_CONSTRAINT_WORDS = new Set([
  "NOT",
  "NULL",
  "DEFAULT",
  "PRIMARY",
  "UNIQUE",
  "REFERENCES",
  "CHECK",
  "CONSTRAINT",
  "GENERATED",
  "COLLATE",
  "DEFERRABLE",
  "INITIALLY",
]);

class Cursor {
  i = 0;
  constructor(
    readonly tokens: Token[],
    readonly src: string,
  ) {}

  peek(offset = 0): Token | undefined {
    return this.tokens[this.i + offset];
  }
  done(): boolean {
    return this.i >= this.tokens.length;
  }
  next(): Token | undefined {
    return this.tokens[this.i++];
  }
  isWord(...words: string[]): boolean {
    const t = this.peek();
    return !!t && t.type === "word" && words.includes(t.value);
  }
  isWordAt(offset: number, ...words: string[]): boolean {
    const t = this.peek(offset);
    return !!t && t.type === "word" && words.includes(t.value);
  }
  accept(...words: string[]): boolean {
    if (this.isWord(...words)) {
      this.i++;
      return true;
    }
    return false;
  }
  /** Accept a sequence of words (all or nothing). */
  acceptSeq(...words: string[]): boolean {
    for (let k = 0; k < words.length; k++) {
      const t = this.peek(k);
      if (!t || t.type !== "word" || t.value !== words[k]) return false;
    }
    this.i += words.length;
    return true;
  }
  ident(): string | null {
    const t = this.peek();
    if (!t) return null;
    if (t.type === "qident") {
      this.i++;
      return t.value;
    }
    if (t.type === "word") {
      this.i++;
      return t.text.toLowerCase();
    }
    return null;
  }
  qname(): QName | null {
    const first = this.ident();
    if (first === null) return null;
    if (this.peek()?.type === "dot") {
      this.i++;
      const second = this.ident();
      if (second === null) return { name: first };
      // three-part names (db.schema.table): keep the last two
      if (this.peek()?.type === "dot") {
        this.i++;
        const third = this.ident();
        return third === null ? { schema: first, name: second } : { schema: second, name: third };
      }
      return { schema: first, name: second };
    }
    return { name: first };
  }
  qnameList(): QName[] {
    const out: QName[] = [];
    for (;;) {
      const q = this.qname();
      if (!q) break;
      out.push(q);
      if (this.peek()?.type === "comma") {
        this.i++;
        continue;
      }
      break;
    }
    return out;
  }
  /** Skip a balanced parenthesised group starting at an lparen. Returns inner tokens. */
  group(): Token[] {
    const out: Token[] = [];
    if (this.peek()?.type !== "lparen") return out;
    let depth = 0;
    while (!this.done()) {
      const t = this.next()!;
      if (t.type === "lparen") {
        depth++;
        if (depth === 1) continue;
      } else if (t.type === "rparen") {
        depth--;
        if (depth === 0) break;
      }
      out.push(t);
    }
    return out;
  }
  hasWordAhead(word: string): boolean {
    for (let k = this.i; k < this.tokens.length; k++) {
      const t = this.tokens[k];
      if (t.type === "word" && t.value === word) return true;
    }
    return false;
  }
  textFrom(startTok: number, endTok = this.i): string {
    if (startTok >= this.tokens.length || endTok <= startTok) return "";
    const a = this.tokens[startTok].start;
    const b = this.tokens[Math.min(endTok, this.tokens.length) - 1].end;
    return this.src.slice(a, b);
  }
}

/** Split tokens on top-level commas. */
function splitTopLevel(tokens: Token[]): Token[][] {
  const parts: Token[][] = [];
  let cur: Token[] = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === "lparen") depth++;
    if (t.type === "rparen") depth--;
    if (t.type === "comma" && depth === 0) {
      parts.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

function identsFromTokens(tokens: Token[]): string[] {
  return splitTopLevel(tokens)
    .map((part) => {
      const t = part[0];
      if (!t) return "";
      if (t.type === "qident") return t.value;
      if (t.type === "word") return t.text.toLowerCase();
      return part.map((p) => p.text).join(" ");
    })
    .filter(Boolean);
}

export function isVolatileExpression(expr: string): boolean {
  const toks = tokenize(expr);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.type === "word" && VOLATILE_FUNCS.includes(t.value) && toks[k + 1]?.type === "lparen") return true;
  }
  return false;
}

function parseColumnDef(c: Cursor, start: number, ifNotExists: boolean): AlterAction {
  const column = c.ident() ?? "?";
  const typeStart = c.i;
  let depth = 0;
  while (!c.done()) {
    const t = c.peek()!;
    if (t.type === "lparen") depth++;
    if (t.type === "rparen") depth--;
    if (depth === 0 && t.type === "word" && COLUMN_CONSTRAINT_WORDS.has(t.value)) break;
    c.i++;
  }
  const type = c.textFrom(typeStart);
  let notNull = false;
  let dflt: string | null = null;
  let identity = false;
  let generated = false;
  let primaryKey = false;
  let unique = false;
  let references: QName | null = null;
  let check = false;
  while (!c.done()) {
    if (c.acceptSeq("NOT", "NULL")) {
      notNull = true;
    } else if (c.accept("NULL")) {
      // explicit nullable
    } else if (c.accept("DEFAULT")) {
      const ds = c.i;
      let d = 0;
      while (!c.done()) {
        const t = c.peek()!;
        if (t.type === "lparen") d++;
        if (t.type === "rparen") d--;
        if (d === 0 && t.type === "word" && COLUMN_CONSTRAINT_WORDS.has(t.value) && c.i > ds) break;
        c.i++;
      }
      dflt = c.textFrom(ds);
    } else if (c.acceptSeq("PRIMARY", "KEY")) {
      primaryKey = true;
      notNull = true;
    } else if (c.accept("UNIQUE")) {
      unique = true;
      if (c.acceptSeq("NULLS", "NOT", "DISTINCT") || c.acceptSeq("NULLS", "DISTINCT")) {
        /* modifiers */
      }
    } else if (c.accept("REFERENCES")) {
      references = c.qname();
      if (c.peek()?.type === "lparen") c.group();
    } else if (c.accept("CHECK")) {
      check = true;
      c.group();
    } else if (c.accept("GENERATED")) {
      if (c.acceptSeq("ALWAYS", "AS", "IDENTITY") || c.acceptSeq("BY", "DEFAULT", "AS", "IDENTITY")) {
        identity = true;
        notNull = true;
        if (c.peek()?.type === "lparen") c.group();
      } else if (c.acceptSeq("ALWAYS", "AS")) {
        generated = true;
        c.group();
        c.accept("STORED", "VIRTUAL");
      }
    } else if (c.accept("CONSTRAINT")) {
      c.ident();
    } else {
      c.next();
    }
  }
  const typeUpper = type.toUpperCase().trim();
  if (/^(SMALL|BIG)?SERIAL\d?$|^SERIAL[248]$/.test(typeUpper)) {
    // serial types add a nextval() default -> rewrite like a volatile default
    identity = true;
    notNull = true;
  }
  return {
    kind: "add_column",
    column,
    type: type.trim(),
    ifNotExists,
    notNull,
    default: dflt,
    volatileDefault: dflt !== null && isVolatileExpression(dflt),
    identity,
    generated,
    primaryKey,
    unique,
    references,
    check,
    text: c.textFrom(start),
  };
}

function parseTableConstraint(c: Cursor, start: number, name: string | null): AlterAction {
  let ctype: ConstraintKind = "unknown";
  let columns: string[] = [];
  let references: QName | null = null;
  let usingIndex: string | null = null;
  if (c.acceptSeq("PRIMARY", "KEY")) ctype = "primary";
  else if (c.accept("UNIQUE")) {
    ctype = "unique";
    if (c.acceptSeq("NULLS", "NOT", "DISTINCT") || c.acceptSeq("NULLS", "DISTINCT")) {
      /* modifiers */
    }
  } else if (c.accept("CHECK")) ctype = "check";
  else if (c.acceptSeq("FOREIGN", "KEY")) ctype = "foreign";
  else if (c.accept("EXCLUDE")) ctype = "exclude";
  else if (c.acceptSeq("NOT", "NULL")) ctype = "not_null";

  if (c.acceptSeq("USING", "INDEX")) {
    usingIndex = c.ident();
  } else if (c.peek()?.type === "lparen") {
    const inner = c.group();
    if (ctype !== "check" && ctype !== "exclude") columns = identsFromTokens(inner);
  }
  let notValid = false;
  while (!c.done()) {
    if (c.accept("REFERENCES")) {
      references = c.qname();
      if (c.peek()?.type === "lparen") c.group();
      continue;
    }
    if (c.acceptSeq("NOT", "VALID")) {
      notValid = true;
      continue;
    }
    if (c.acceptSeq("USING", "INDEX")) {
      // "USING INDEX TABLESPACE x" for PK/unique index params
      c.next();
      continue;
    }
    c.next();
  }
  return { kind: "add_constraint", name, ctype, notValid, usingIndex, columns, references, text: c.textFrom(start) };
}

function parseAlterAction(tokens: Token[], src: string): AlterAction {
  const c = new Cursor(tokens, src);
  const text = c.textFrom(0, tokens.length);
  if (c.accept("ADD")) {
    if (c.accept("CONSTRAINT")) {
      const name = c.ident();
      return parseTableConstraint(c, 0, name);
    }
    if (c.isWord("PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "EXCLUDE")) {
      return parseTableConstraint(c, 0, null);
    }
    c.accept("COLUMN");
    const ine = c.acceptSeq("IF", "NOT", "EXISTS");
    return parseColumnDef(c, 0, ine);
  }
  if (c.accept("DROP")) {
    if (c.accept("CONSTRAINT")) {
      const ifExists = c.acceptSeq("IF", "EXISTS");
      const name = c.ident() ?? "?";
      const cascade = c.hasWordAhead("CASCADE");
      return { kind: "drop_constraint", name, ifExists, cascade, text };
    }
    c.accept("COLUMN");
    const ifExists = c.acceptSeq("IF", "EXISTS");
    const column = c.ident() ?? "?";
    const cascade = c.hasWordAhead("CASCADE");
    return { kind: "drop_column", column, ifExists, cascade, text };
  }
  if (c.accept("ALTER")) {
    if (c.accept("CONSTRAINT")) return { kind: "other", text };
    c.accept("COLUMN");
    const column = c.ident() ?? "?";
    if (c.acceptSeq("SET", "DATA", "TYPE") || c.accept("TYPE")) {
      const ts = c.i;
      while (!c.done() && !c.isWord("USING", "COLLATE")) c.next();
      const type = c.textFrom(ts).trim();
      let using: string | null = null;
      if (c.accept("COLLATE")) c.ident();
      if (c.accept("USING")) {
        const us = c.i;
        c.i = c.tokens.length;
        using = c.textFrom(us);
      }
      return { kind: "alter_column_type", column, type, using, text };
    }
    if (c.acceptSeq("SET", "NOT", "NULL")) return { kind: "set_not_null", column, text };
    if (c.acceptSeq("DROP", "NOT", "NULL")) return { kind: "drop_not_null", column, text };
    if (c.acceptSeq("SET", "DEFAULT")) {
      const ds = c.i;
      c.i = c.tokens.length;
      return { kind: "set_default", column, expr: c.textFrom(ds), text };
    }
    if (c.acceptSeq("DROP", "DEFAULT")) return { kind: "drop_default", column, text };
    if (c.accept("ADD") && c.accept("GENERATED")) return { kind: "add_identity", column, text };
    return { kind: "other", text };
  }
  if (c.accept("RENAME")) {
    if (c.accept("TO")) return { kind: "rename_table", to: c.ident() ?? "?", text };
    if (c.accept("CONSTRAINT")) {
      const from = c.ident() ?? "?";
      c.accept("TO");
      return { kind: "rename_constraint", from, to: c.ident() ?? "?", text };
    }
    c.accept("COLUMN");
    const from = c.ident() ?? "?";
    c.accept("TO");
    return { kind: "rename_column", from, to: c.ident() ?? "?", text };
  }
  if (c.acceptSeq("VALIDATE", "CONSTRAINT")) return { kind: "validate_constraint", name: c.ident() ?? "?", text };
  if (c.acceptSeq("SET", "SCHEMA")) return { kind: "set_schema", schema: c.ident() ?? "?", text };
  if (c.acceptSeq("SET", "LOGGED")) return { kind: "set_logged", logged: true, text };
  if (c.acceptSeq("SET", "UNLOGGED")) return { kind: "set_logged", logged: false, text };
  return { kind: "other", text };
}

export function parseStatement(sql: string): ParsedStatement {
  const tokens = tokenize(sql);
  const c = new Cursor(tokens, sql);
  const first = c.peek();
  if (!first) return { kind: "unknown", firstWord: "" };
  if (first.type !== "word") return { kind: "unknown", firstWord: first.text };

  // WITH ... (CTE). Data-modifying CTEs can hide DELETE/UPDATE/INSERT/MERGE inside the
  // CTE bodies, so classify by the most dangerous verb found at ANY depth.
  if (c.isWord("WITH")) {
    // Parse EVERY data-modifying body on its own and keep the worst (unbounded beats bounded).
    const verbs = new Set(["DELETE", "UPDATE", "INSERT", "MERGE", "SELECT"]);
    const rank = (p: ParsedStatement): number => {
      if (p.kind === "delete") return p.hasWhere ? 6 : 8;
      if (p.kind === "update") return p.hasWhere ? 5 : 7;
      if (p.kind === "insert") return 3;
      if (p.kind === "select") return 1;
      return 2;
    };
    let worst: ParsedStatement | null = null;
    let depth = 0;
    for (let k = 1; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.type === "lparen") depth++;
      if (t.type === "rparen") depth--;
      if (t.type !== "word" || !verbs.has(t.value)) continue;
      const prev = tokens[k - 1];
      const prev2 = tokens[k - 2];
      // Skip only well-known non-statement uses; everything else counts (fail closed).
      const nonStatement =
        prev?.type === "word" &&
        ((t.value === "UPDATE" && (prev.value === "FOR" || prev.value === "DO" || prev.value === "ON" || (prev.value === "KEY" && prev2?.value === "NO"))) ||
          (t.value === "DELETE" && prev.value === "ON") ||
          ((t.value === "UPDATE" || t.value === "DELETE" || t.value === "INSERT") && prev.value === "THEN"));
      if (nonStatement) continue;
      // the body ends where its enclosing parenthesis closes
      let end = sql.length;
      let d = depth;
      for (let j = k + 1; j < tokens.length; j++) {
        const u = tokens[j];
        if (u.type === "lparen") d++;
        if (u.type === "rparen") {
          d--;
          if (d < depth) {
            end = u.start;
            break;
          }
        }
      }
      let inner = parseStatement(sql.slice(t.start, end));
      // A DELETE/UPDATE we could not classify is treated as unbounded (fail closed).
      if (t.value === "DELETE" && inner.kind !== "delete") inner = { kind: "delete", table: { name: "?" }, hasWhere: false };
      if (t.value === "UPDATE" && inner.kind !== "update" && inner.kind !== "delete") inner = { kind: "update", table: { name: "?" }, hasWhere: false };
      if (!worst || rank(inner) > rank(worst)) worst = inner;
    }
    return worst ?? { kind: "unknown", firstWord: "WITH" };
  }
  if (c.isWord("MERGE")) return parseMerge(c);

  switch (first.value) {
    case "BEGIN":
    case "START":
    case "COMMIT":
    case "END":
    case "ROLLBACK":
    case "SAVEPOINT":
    case "RELEASE":
      return { kind: "transaction_control", verb: first.value };
    case "SET":
    case "RESET":
      return { kind: "set", text: sql };
    case "COMMENT":
      return { kind: "comment" };
    case "GRANT":
    case "REVOKE":
      return { kind: "grant" };
    case "SELECT":
    case "VALUES":
    case "SHOW":
    case "EXPLAIN":
      return { kind: "select" };
    case "DO":
      return { kind: "do_block" };
    case "VACUUM": {
      c.next();
      let full = c.isWord("FULL");
      if (c.peek()?.type === "lparen") {
        const inner = c.group();
        full = inner.some((t) => t.type === "word" && t.value === "FULL");
      }
      return { kind: "maintenance", verb: "VACUUM", full };
    }
    case "CLUSTER":
      return { kind: "maintenance", verb: "CLUSTER", full: true };
    case "REINDEX": {
      c.next();
      let concurrently = false;
      if (c.peek()?.type === "lparen") {
        const inner = c.group();
        concurrently = inner.some((t) => t.type === "word" && t.value === "CONCURRENTLY");
      }
      while (!c.done()) {
        if (c.accept("CONCURRENTLY")) concurrently = true;
        else c.next();
      }
      return { kind: "reindex", concurrently };
    }
    case "LOCK": {
      c.next();
      c.accept("TABLE");
      c.accept("ONLY");
      const tables = c.qnameList();
      let mode = "ACCESS EXCLUSIVE";
      if (c.accept("IN")) {
        const ms = c.i;
        while (!c.done() && !c.isWord("MODE")) c.next();
        mode = c.textFrom(ms).toUpperCase();
      }
      return { kind: "lock", tables, mode };
    }
    case "TRUNCATE": {
      c.next();
      c.accept("TABLE");
      c.accept("ONLY");
      const tables = c.qnameList();
      return { kind: "truncate", tables, cascade: c.hasWordAhead("CASCADE") };
    }
    case "DELETE": {
      c.next();
      c.accept("FROM");
      c.accept("ONLY");
      const table = c.qname() ?? { name: "?" };
      return { kind: "delete", table, hasWhere: c.hasWordAhead("WHERE") };
    }
    case "UPDATE": {
      c.next();
      c.accept("ONLY");
      const table = c.qname() ?? { name: "?" };
      return { kind: "update", table, hasWhere: c.hasWordAhead("WHERE") };
    }
    case "INSERT": {
      c.next();
      c.accept("INTO");
      const table = c.qname() ?? { name: "?" };
      return { kind: "insert", table };
    }
    case "CREATE":
      return parseCreate(c);
    case "DROP":
      return parseDrop(c);
    case "ALTER":
      return parseAlter(c, sql);
    default:
      return { kind: "unknown", firstWord: first.value };
  }
}

/**
 * MERGE can delete or overwrite any row matched by its join condition, so it is never treated
 * as "bounded": WHEN ... THEN DELETE → delete (data loss), WHEN ... THEN UPDATE → update.
 */
function parseMerge(c: Cursor): ParsedStatement {
  c.next(); // MERGE
  c.accept("INTO");
  c.accept("ONLY");
  const table = c.qname() ?? { name: "?" };
  let deletes = false;
  let updates = false;
  for (let k = c.i; k < c.tokens.length; k++) {
    const t = c.tokens[k];
    if (t.type === "word" && t.value === "THEN") {
      const n = c.tokens[k + 1];
      if (n?.type === "word" && n.value === "DELETE") deletes = true;
      if (n?.type === "word" && n.value === "UPDATE") updates = true;
    }
  }
  if (deletes) return { kind: "delete", table, hasWhere: false };
  if (updates) return { kind: "update", table, hasWhere: false };
  return { kind: "insert", table };
}

function parseCreate(c: Cursor): ParsedStatement {
  c.next(); // CREATE
  const orReplace = c.acceptSeq("OR", "REPLACE");
  c.accept("GLOBAL", "LOCAL");
  c.accept("TEMP", "TEMPORARY", "UNLOGGED");

  if (c.isWord("UNIQUE") || c.isWord("INDEX")) {
    const unique = c.accept("UNIQUE");
    c.accept("INDEX");
    const concurrently = c.accept("CONCURRENTLY");
    const ifNotExists = c.acceptSeq("IF", "NOT", "EXISTS");
    let name: string | null = null;
    if (!c.isWord("ON")) name = c.ident();
    c.accept("ON");
    c.accept("ONLY");
    const table = c.qname() ?? { name: "?" };
    if (c.accept("USING")) c.ident();
    const columns = identsFromTokens(c.group());
    const partial = c.hasWordAhead("WHERE");
    return { kind: "create_index", name, table, unique, concurrently, ifNotExists, columns, partial };
  }

  if (c.accept("TABLE")) {
    const ifNotExists = c.acceptSeq("IF", "NOT", "EXISTS");
    const table = c.qname() ?? { name: "?" };
    if (c.isWord("PARTITION") || c.isWordAt(0, "PARTITION")) {
      return { kind: "create_table", table, ifNotExists, asSelect: false, columns: [], partitionOf: true };
    }
    let columns: string[] = [];
    if (c.peek()?.type === "lparen") {
      const inner = c.group();
      columns = splitTopLevel(inner)
        .filter((p) => {
          const w = p[0];
          return !(w?.type === "word" && ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN", "EXCLUDE", "LIKE"].includes(w.value));
        })
        .map((p) => (p[0]?.type === "qident" ? p[0].value : (p[0]?.text ?? "").toLowerCase()))
        .filter(Boolean);
    }
    const asSelect = c.hasWordAhead("AS") && !columns.length;
    return { kind: "create_table", table, ifNotExists, asSelect, columns, partitionOf: false };
  }

  if (c.accept("TYPE")) {
    const name = c.qname() ?? { name: "?" };
    if (c.acceptSeq("AS", "ENUM")) {
      const values = splitTopLevel(c.group())
        .map((p) => p[0])
        .filter((t) => t && t.type === "string")
        .map((t) => t!.text.slice(1, -1).replace(/''/g, "'"));
      return { kind: "create_enum", name, values };
    }
    return { kind: "create_other", object: "TYPE", name, orReplace };
  }

  // CREATE [MATERIALIZED] VIEW / FUNCTION / TRIGGER / SCHEMA / EXTENSION / SEQUENCE ...
  const objWords: string[] = [];
  while (!c.done() && c.peek()!.type === "word" && objWords.length < 3) {
    const w = c.peek()!.value;
    if (["IF", "NOT", "EXISTS"].includes(w)) break;
    objWords.push(w);
    c.next();
    if (["VIEW", "FUNCTION", "PROCEDURE", "TRIGGER", "SCHEMA", "EXTENSION", "SEQUENCE", "POLICY", "ROLE", "DOMAIN", "AGGREGATE", "RULE", "PUBLICATION", "SUBSCRIPTION"].includes(w)) break;
  }
  c.acceptSeq("IF", "NOT", "EXISTS");
  const name = c.qname();
  return { kind: "create_other", object: objWords.join(" "), name, orReplace };
}

function parseDrop(c: Cursor): ParsedStatement {
  c.next(); // DROP
  if (c.accept("TABLE")) {
    const ifExists = c.acceptSeq("IF", "EXISTS");
    const tables = c.qnameList();
    return { kind: "drop_table", tables, ifExists, cascade: c.hasWordAhead("CASCADE") };
  }
  if (c.accept("INDEX")) {
    const concurrently = c.accept("CONCURRENTLY");
    const ifExists = c.acceptSeq("IF", "EXISTS");
    const names = c.qnameList();
    return { kind: "drop_index", names, concurrently, ifExists, cascade: c.hasWordAhead("CASCADE") };
  }
  if (c.accept("TYPE")) {
    const ifExists = c.acceptSeq("IF", "EXISTS");
    const names = c.qnameList();
    return { kind: "drop_type", names, ifExists, cascade: c.hasWordAhead("CASCADE") };
  }
  const objWords: string[] = [];
  while (!c.done() && c.peek()!.type === "word" && !c.isWord("IF") && objWords.length < 3) {
    const w = c.next()!.value;
    objWords.push(w);
    if (["VIEW", "FUNCTION", "PROCEDURE", "TRIGGER", "SCHEMA", "EXTENSION", "SEQUENCE", "POLICY", "ROLE", "DOMAIN", "DATABASE", "OWNED"].includes(w)) break;
  }
  const ifExists = c.acceptSeq("IF", "EXISTS");
  const names = c.qnameList();
  return { kind: "drop_other", object: objWords.join(" "), names, ifExists, cascade: c.hasWordAhead("CASCADE") };
}

function parseAlter(c: Cursor, src: string): ParsedStatement {
  c.next(); // ALTER
  if (c.accept("TABLE")) {
    const ifExists = c.acceptSeq("IF", "EXISTS");
    c.accept("ONLY");
    const table = c.qname() ?? { name: "?" };
    if (c.peek()?.type === "op" && c.peek()!.text === "*") c.next();
    const rest = c.tokens.slice(c.i);
    const actions = splitTopLevel(rest).map((part) => parseAlterAction(part, src));
    return { kind: "alter_table", table, ifExists, actions };
  }
  if (c.accept("INDEX")) {
    c.acceptSeq("IF", "EXISTS");
    const name = c.qname() ?? { name: "?" };
    let renameTo: string | null = null;
    if (c.acceptSeq("RENAME", "TO")) renameTo = c.ident();
    return { kind: "alter_index", name, renameTo };
  }
  if (c.accept("TYPE")) {
    const name = c.qname() ?? { name: "?" };
    if (c.acceptSeq("ADD", "VALUE")) {
      c.acceptSeq("IF", "NOT", "EXISTS");
      const v = c.next();
      const value = v && v.type === "string" ? v.text.slice(1, -1).replace(/''/g, "'") : (v?.text ?? "?");
      return { kind: "alter_type_add_value", name, value };
    }
    if (c.acceptSeq("RENAME", "VALUE")) {
      const a = c.next();
      c.accept("TO");
      const b = c.next();
      const unq = (t?: Token) => (t && t.type === "string" ? t.text.slice(1, -1) : (t?.text ?? "?"));
      return { kind: "alter_type_rename_value", name, from: unq(a), to: unq(b) };
    }
    return { kind: "alter_type_other", name };
  }
  const obj = c.peek()?.value ?? "";
  return { kind: "alter_other", object: obj };
}
