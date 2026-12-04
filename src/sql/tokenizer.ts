/**
 * A tolerant PostgreSQL tokenizer. It never throws: unknown characters become
 * "op" tokens. It understands single-quoted strings (incl. E'' and ''
 * escapes), double-quoted identifiers, dollar-quoted bodies, line and nested
 * block comments — enough to split statements and classify DDL reliably.
 */

export type TokenType =
  | "word"
  | "qident"
  | "string"
  | "number"
  | "op"
  | "lparen"
  | "rparen"
  | "comma"
  | "semicolon"
  | "dot"
  | "comment";

export interface Token {
  type: TokenType;
  /** Raw text as it appears in the source. */
  text: string;
  /** For words: upper-case form. For qident: unquoted identifier. */
  value: string;
  start: number;
  end: number;
}

const WORD_START = /[A-Za-z_\u0080-￿]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-￿]/;

export function tokenize(sql: string, keepComments = false): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = sql.length;

  const push = (type: TokenType, start: number, end: number, value?: string) => {
    const text = sql.slice(start, end);
    tokens.push({ type, text, value: value ?? text, start, end });
  };

  while (i < n) {
    const c = sql[i];

    // whitespace
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      i++;
      continue;
    }

    // line comment
    if (c === "-" && sql[i + 1] === "-") {
      const start = i;
      while (i < n && sql[i] !== "\n") i++;
      if (keepComments) push("comment", start, i);
      continue;
    }

    // block comment (nested)
    if (c === "/" && sql[i + 1] === "*") {
      const start = i;
      let depth = 0;
      while (i < n) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
          if (depth === 0) break;
        } else i++;
      }
      if (keepComments) push("comment", start, i);
      continue;
    }

    // E'...' escape strings
    if ((c === "E" || c === "e") && sql[i + 1] === "'") {
      const start = i;
      i += 2;
      while (i < n) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      push("string", start, i);
      continue;
    }

    // standard string
    if (c === "'") {
      const start = i;
      i++;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      push("string", start, i);
      continue;
    }

    // quoted identifier
    if (c === '"') {
      const start = i;
      i++;
      let val = "";
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        val += sql[i];
        i++;
      }
      push("qident", start, i, val);
      continue;
    }

    // dollar quoting: $$ or $tag$
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const start = i;
        const close = sql.indexOf(tag, i + tag.length);
        i = close === -1 ? n : close + tag.length;
        push("string", start, i);
        continue;
      }
      // positional parameter like $1
      const p = /^\$\d+/.exec(sql.slice(i, i + 12));
      if (p) {
        push("op", i, i + p[0].length);
        i += p[0].length;
        continue;
      }
    }

    if (WORD_START.test(c)) {
      const start = i;
      i++;
      while (i < n && WORD_PART.test(sql[i])) i++;
      const text = sql.slice(start, i);
      push("word", start, i, text.toUpperCase());
      continue;
    }

    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      const start = i;
      i++;
      while (i < n && /[0-9.eE_]/.test(sql[i])) {
        if ((sql[i] === "e" || sql[i] === "E") && (sql[i + 1] === "-" || sql[i + 1] === "+")) i++;
        i++;
      }
      push("number", start, i);
      continue;
    }

    if (c === "(") {
      push("lparen", i, i + 1);
      i++;
      continue;
    }
    if (c === ")") {
      push("rparen", i, i + 1);
      i++;
      continue;
    }
    if (c === ",") {
      push("comma", i, i + 1);
      i++;
      continue;
    }
    if (c === ";") {
      push("semicolon", i, i + 1);
      i++;
      continue;
    }
    if (c === ".") {
      push("dot", i, i + 1);
      i++;
      continue;
    }

    // operators: group consecutive operator chars
    const start = i;
    if (c === ":" && sql[i + 1] === ":") {
      i += 2;
    } else {
      i++;
      while (i < n && /[+\-*/<>=~!@#%^&|`?]/.test(sql[i]) && /[+\-*/<>=~!@#%^&|`?]/.test(c)) {
        if (sql[i] === "-" && sql[i + 1] === "-") break;
        if (sql[i] === "/" && sql[i + 1] === "*") break;
        i++;
      }
    }
    push("op", start, i);
  }

  return tokens;
}
