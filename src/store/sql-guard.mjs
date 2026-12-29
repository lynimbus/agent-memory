/**
 * Pure read-only SQL lexical validation, recursive CTE blocking, and parameter checks.
 */

export const SQL_LIMITS = Object.freeze({
  maxSqlLength: 4096,
  maxParams: 64,
  maxRows: 500,
  maxBytes: 256 * 1024,
  timeoutMs: 2000,
});

export const BLOCKED_SQL_FUNCTIONS = new Set(["zeroblob", "randomblob", "printf", "format"]);

const FROM_TERMINATORS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "SELECT",
  "VALUES",
  "SET",
]);

function readQuotedSegment(sql, start, quote) {
  let i = start + 1;
  const n = sql.length;
  let value = "";
  while (i < n) {
    if (sql[i] === quote && sql[i + 1] === quote) {
      value += quote;
      i += 2;
      continue;
    }
    if (sql[i] === quote) return { value, nextIndex: i + 1 };
    value += sql[i];
    i += 1;
  }
  return { value, nextIndex: i };
}

function tokenizeSql(sql) {
  const tokens = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
    } else if ((ch === "x" || ch === "X") && next === "'") {
      const { nextIndex } = readQuotedSegment(sql, i + 1, "'");
      tokens.push({ type: "string" });
      i = nextIndex;
    } else if (ch === "'") {
      const { nextIndex } = readQuotedSegment(sql, i, "'");
      tokens.push({ type: "string" });
      i = nextIndex;
    } else if (ch === '"' || ch === "`") {
      const { value, nextIndex } = readQuotedSegment(sql, i, ch);
      tokens.push({ type: "ident", value });
      i = nextIndex;
    } else if (ch === "[") {
      i += 1;
      const start = i;
      while (i < n && sql[i] !== "]") i += 1;
      tokens.push({ type: "ident", value: sql.slice(start, i) });
      if (i < n) i += 1;
    } else if (/[A-Za-z_\x80-\uffff]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$\x80-\uffff]/.test(sql[i])) i += 1;
      const value = sql.slice(start, i);
      tokens.push({ type: "word", value, upper: value.toUpperCase() });
    } else if (ch === "(" || ch === ")" || ch === "," || ch === ";" || ch === ".") {
      tokens.push({ type: "punct", value: ch });
      i += 1;
    } else {
      tokens.push({ type: "other", value: ch });
      i += 1;
    }
  }
  return tokens;
}

function findMatchingParen(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === "punct" && t.value === "(") depth += 1;
    else if (t.type === "punct" && t.value === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function cteBodyReferencesTable(bodyTokens, targetLower) {
  // Parenthesis-scoped state machine tracking table-reference positions in FROM/JOIN clauses.
  // Each stack frame holds:
  //   - inFrom: true while scanning a FROM/JOIN table-source list in the current paren scope.
  //   - expectTable: true when the next identifier denotes a table name (after FROM, JOIN, or
  //     a comma join), and false after consuming a table name or entering a parenthesized
  //     table expression / subquery (so aliases and ON/USING expressions are not misread as tables).
  const stack = [{ inFrom: false, expectTable: false }];

  for (let i = 0; i < bodyTokens.length; i += 1) {
    const t = bodyTokens[i];
    const frame = stack[stack.length - 1];

    if (t.type === "punct" && t.value === "(") {
      const next = bodyTokens[i + 1];
      const isSubquery =
        next?.type === "word" && (next.upper === "SELECT" || next.upper === "VALUES" || next.upper === "WITH");
      // Parenthesized JOIN expressions like `FROM (a JOIN b)` keep table-source context inside
      // the inner frame; subqueries (`(SELECT ...)`) and non-table parens (`ON (...)`, `IN (...)`)
      // start a fresh non-FROM frame. In both cases the outer frame has consumed its table slot.
      if (frame.inFrom && frame.expectTable && !isSubquery) {
        frame.expectTable = false;
        stack.push({ inFrom: true, expectTable: true });
      } else {
        if (frame.inFrom && frame.expectTable) frame.expectTable = false;
        stack.push({ inFrom: false, expectTable: false });
      }
      continue;
    }

    if (t.type === "punct" && t.value === ")") {
      if (stack.length > 1) stack.pop();
      continue;
    }

    if (t.type === "word") {
      // `FROM` enters table-source scanning; `JOIN` expects the next table; any clause
      // terminator (`WHERE`, `GROUP`, `UNION`, etc.) exits the FROM clause for this frame.
      if (t.upper === "FROM") {
        frame.inFrom = true;
        frame.expectTable = true;
        continue;
      }
      if (frame.inFrom && t.upper === "JOIN") {
        frame.expectTable = true;
        continue;
      }
      if (frame.inFrom && FROM_TERMINATORS.has(t.upper)) {
        frame.inFrom = false;
        frame.expectTable = false;
        continue;
      }
    }

    // Comma inside a FROM list introduces another table source.
    if (frame.inFrom && t.type === "punct" && t.value === ",") {
      frame.expectTable = true;
      continue;
    }

    if (frame.inFrom && frame.expectTable && (t.type === "word" || t.type === "ident")) {
      const next = bodyTokens[i + 1];
      if (next?.type === "punct" && next.value === ".") {
        // Schema-qualified name (`schema.table`): skip qualifier and `.` while keeping
        // expectTable=true so the table identifier itself is checked on the next iteration.
        i += 1;
        continue;
      }
      if (t.value.toLowerCase() === targetLower) return true;
      frame.expectTable = false;
    }
  }

  return false;
}

function assertNoRecursiveCtes(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== "word" || t.upper !== "WITH") continue;

    let idx = i + 1;
    if (tokens[idx]?.type === "word" && tokens[idx].upper === "RECURSIVE") {
      throw new Error("Recursive CTEs (WITH RECURSIVE) are not allowed");
    }

    while (idx < tokens.length) {
      const nameTok = tokens[idx];
      if (!nameTok || (nameTok.type !== "word" && nameTok.type !== "ident")) break;
      const cteNameLower = nameTok.value.toLowerCase();
      idx += 1;

      // Optional column list: cte_name(col1, col2)
      if (tokens[idx]?.type === "punct" && tokens[idx].value === "(") {
        const closeCols = findMatchingParen(tokens, idx);
        if (closeCols === -1) break;
        idx = closeCols + 1;
      }

      if (!(tokens[idx]?.type === "word" && tokens[idx].upper === "AS")) break;
      idx += 1;

      // Optional [NOT] MATERIALIZED
      if (tokens[idx]?.type === "word" && tokens[idx].upper === "NOT") idx += 1;
      if (tokens[idx]?.type === "word" && tokens[idx].upper === "MATERIALIZED") idx += 1;

      if (!(tokens[idx]?.type === "punct" && tokens[idx].value === "(")) break;
      const closeBody = findMatchingParen(tokens, idx);
      if (closeBody === -1) break;

      const bodyTokens = tokens.slice(idx + 1, closeBody);
      if (cteBodyReferencesTable(bodyTokens, cteNameLower)) {
        throw new Error(`Recursive CTEs (self-referencing CTE "${nameTok.value}") are not allowed`);
      }

      idx = closeBody + 1;
      if (tokens[idx]?.type === "punct" && tokens[idx].value === ",") {
        idx += 1;
        continue;
      }
      break;
    }
  }
}

function validateSqlParams(params, maxSqlLength, maxParams) {
  if (!Array.isArray(params)) throw new Error("SQL params must be an array");
  if (params.length > maxParams) throw new Error(`SQL params exceed maximum count of ${maxParams}`);
  for (let i = 0; i < params.length; i += 1) {
    const p = params[i];
    if (p === null || typeof p === "boolean") continue;
    if (typeof p === "number") {
      if (!Number.isFinite(p)) throw new Error(`Invalid SQL param at index ${i}: non-finite number`);
      continue;
    }
    if (typeof p === "string") {
      if (p.length > maxSqlLength) {
        throw new Error(`SQL param at index ${i} exceeds maximum length of ${maxSqlLength} characters`);
      }
      continue;
    }
    if (p instanceof Uint8Array) {
      if (p.byteLength > maxSqlLength) {
        throw new Error(`SQL param at index ${i} exceeds maximum size of ${maxSqlLength} bytes`);
      }
      continue;
    }
    throw new Error(`Invalid SQL param at index ${i}: unsupported type ${typeof p}`);
  }
}

export function validateReadonlySql(
  statement,
  params = [],
  { maxSqlLength = SQL_LIMITS.maxSqlLength, maxParams = SQL_LIMITS.maxParams } = {},
) {
  if (typeof statement !== "string") throw new Error("SQL statement must be a string");
  const clean = statement.trim();
  if (!clean) throw new Error("SQL statement must not be empty");
  if (clean.length > maxSqlLength) {
    throw new Error(`SQL statement exceeds maximum length of ${maxSqlLength} characters`);
  }

  const tokens = tokenizeSql(clean);
  if (tokens.length > 0 && tokens[tokens.length - 1].type === "punct" && tokens[tokens.length - 1].value === ";") {
    tokens.pop();
  }
  if (tokens.some((t) => t.type === "punct" && t.value === ";")) {
    throw new Error("Multi-statement SQL is not allowed");
  }

  const first = tokens[0];
  const second = tokens[1];
  const isAllowedLead =
    first?.type === "word" &&
    (first.upper === "SELECT" ||
      first.upper === "WITH" ||
      first.upper === "EXPLAIN" ||
      (first.upper === "PRAGMA" && second?.type === "word" && second.upper === "TABLE_INFO"));
  if (!isAllowedLead) {
    throw new Error("Only read-only SQL (SELECT / WITH / EXPLAIN / PRAGMA table_info) is allowed");
  }

  assertNoRecursiveCtes(tokens);

  for (let i = 0; i < tokens.length - 1; i += 1) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (
      (t.type === "word" || t.type === "ident") &&
      next.type === "punct" &&
      next.value === "(" &&
      BLOCKED_SQL_FUNCTIONS.has(t.value.toLowerCase())
    ) {
      throw new Error(
        "Unbounded blob or string generators (zeroblob / randomblob / printf / format) are not allowed",
      );
    }
  }

  validateSqlParams(params, maxSqlLength, maxParams);
  return clean;
}
