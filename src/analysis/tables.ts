import { LEXICONS, type SqlLexicon } from './lexicon.js';
import { maskSqlTextUnquotingIdentifiers } from './sql-text.js';

export const MAX_TABLES = 20;

export interface TableExtraction {
  readonly tables: string[];
  /** True when the query referenced more tables than the MAX_TABLES cap. */
  readonly truncated: boolean;
}

interface TableNodeShape {
  kind: 'TableNode';
  table: { schema?: { name: string }; identifier: { name: string } };
}

/**
 * Nodes whose payload is bound application data, not query structure:
 * insert rows (PrimitiveValueListNode.values) and where/sql-template values
 * (ValueNode.value). The walk treats them as leaves — descending would let a
 * table-shaped JSON value surface as a table name (a PII leak cached for
 * every later query with the same SQL), invoke getters, recurse through
 * cycles, and cost O(payload) (a Buffer is walked byte by byte).
 */
const VALUE_NODE_KINDS = new Set(['ValueNode', 'PrimitiveValueListNode']);

/** Names of the CTEs visible at a point in the tree; an unqualified reference
 *  to one of them is not a physical table. */
type CteScope = ReadonlySet<string>;

interface WithNodeShape {
  kind: 'WithNode';
  recursive?: boolean;
  expressions: ReadonlyArray<{
    name: { table: TableNodeShape };
    expression: unknown;
  }>;
}

/**
 * Generic recursive walk over the operation-node tree collecting every
 * TableNode that is not a reference to a CTE. Walking generically (instead of
 * per-clause) covers joins, subqueries, CTEs and dialect-specific nodes for
 * free.
 */
export function extractTables(node: object): TableExtraction {
  const tables = new Set<string>();
  const state = { truncated: false };
  walk(node, tables, new Set(), state);
  return { tables: [...tables], truncated: state.truncated };
}

function walk(
  value: unknown,
  tables: Set<string>,
  scope: CteScope,
  state: { truncated: boolean },
): void {
  if (state.truncated || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item, tables, scope, state);
    return;
  }
  const node = value as { kind?: string; with?: WithNodeShape };
  if (node.kind !== undefined && VALUE_NODE_KINDS.has(node.kind)) return;
  if (node.kind === 'TableNode') {
    const { table } = node as unknown as TableNodeShape;
    if (!table.schema && scope.has(table.identifier.name)) return;
    const name = table.schema
      ? `${table.schema.name}.${table.identifier.name}`
      : table.identifier.name;
    if (!tables.has(name)) {
      if (tables.size >= MAX_TABLES) {
        state.truncated = true; // a 21st distinct table exists; stop walking
        return;
      }
      tables.add(name);
    }
    return;
  }
  const withNode = node.with?.kind === 'WithNode' ? node.with : undefined;
  const inner = withNode ? new Set([...scope, ...cteNames(withNode)]) : scope;
  for (const [key, child] of Object.entries(node)) {
    // ReferenceNode.table qualifies a column reference (e.g. `c2.id`) and may
    // carry an alias rather than a base table name — it is not a table
    // location (FROM/JOIN/INTO/UPDATE target), so it must not be collected.
    if (node.kind === 'ReferenceNode' && key === 'table') continue;
    if (key === 'with' && withNode) continue;
    // An INSERT/MERGE target is always a physical table, never a CTE.
    walk(child, tables, key === 'into' ? scope : inner, state);
  }
  // Last, so the main statement's tables come before those only a CTE reads.
  if (withNode) walkCtes(withNode, tables, scope, state);
}

/** Each CTE body sees the CTEs defined before it, and itself only when the
 *  list is RECURSIVE: `with orders as (select … from orders)` reads the
 *  physical table. */
function walkCtes(
  node: WithNodeShape,
  tables: Set<string>,
  outer: CteScope,
  state: { truncated: boolean },
): void {
  const scope = new Set(node.recursive ? [...outer, ...cteNames(node)] : outer);
  for (const cte of node.expressions) {
    walk(cte.expression, tables, scope, state);
    scope.add(cte.name.table.table.identifier.name);
  }
}

function cteNames(node: WithNodeShape): string[] {
  return node.expressions.map((cte) => cte.name.table.table.identifier.name);
}

/** Words (non-ASCII characters count as letters), else single characters. */
const TOKEN = /[\w$\u0080-\uffff]+|\S/g;
const WORD = /^[A-Za-z_\u0080-\uffff]/;

/** Keywords that a table name (optionally after ONLY) can follow. */
const TABLE_ANCHORS = new Set(['from', 'join', 'into', 'update', 'truncate']);

/** Before UPDATE, these mean it is not a statement: `ON CONFLICT DO UPDATE`,
 *  `ON DUPLICATE KEY UPDATE`, `FOR [NO KEY] UPDATE`, `ON UPDATE CASCADE`. */
const NOT_UPDATE_STATEMENT = new Set(['do', 'key', 'for', 'on']);

/** Functions whose argument syntax uses FROM: `extract(year from x)`. */
const FROM_ARGUMENT_FUNCTIONS = new Set(['extract', 'substring', 'trim', 'overlay']);

/** Reserved words that can directly follow an anchor without naming a table
 *  (`UPDATE SET` in MERGE, `JOIN LATERAL`). */
const NOT_A_TABLE = new Set(['set', 'lateral', 'select', 'values']);

/** T-SQL accepts table hints without WITH: `FROM orders (NOLOCK)`. Any other
 *  `FROM name (` is a function call. */
const TABLE_HINTS = new Set(['nolock', 'readpast', 'updlock', 'rowlock', 'holdlock']);

/**
 * Best-effort extraction for RawNode queries, on masked SQL so table-like
 * words inside comments and string literals are never matched. Quoted
 * identifiers holding one simple name are unquoted first, so `FROM "orders"`
 * extracts `orders`; any other quoted name is a `?` token, which never
 * matches a name. CTE aliases are excluded (they are not real tables), and
 * tables referenced by the main statement (paren-depth 0) are ordered before
 * tables that only appear inside CTE bodies/subqueries — so `primaryTable`/
 * `db.collection.name` agrees with the operation verb for
 * `WITH ... INSERT INTO target ...`.
 *
 * Works on a flat token list in linear time. Regexes over the masked text are
 * a trap here: blanked comments are long whitespace runs, which adjacent
 * `\s*`/`\s+` quantifiers backtrack over quadratically.
 */
export function extractTablesFromRawSql(
  sql: string,
  lexicon: SqlLexicon = LEXICONS.unknown,
): TableExtraction {
  const tokens = maskSqlTextUnquotingIdentifiers(sql, lexicon).match(TOKEN) ?? [];
  const words = tokens.map((token) => token.toLowerCase());
  const aliases = collectCteAliases(words);
  const topLevel = new Set<string>();
  const nested = new Set<string>();
  const openers: Array<string | undefined> = []; // the word before each open paren
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === '(') openers.push(words[i - 1]);
    else if (word === ')') openers.pop();
    if (!TABLE_ANCHORS.has(word) || !isTableClause(word, words[i - 1], openers.at(-1))) continue;
    const name = tableNameAfter(i, tokens, words);
    if (name === undefined || aliases.has(name.toLowerCase())) continue;
    (openers.length === 0 ? topLevel : nested).add(name);
  }
  const all = [...new Set([...topLevel, ...nested])];
  return { tables: all.slice(0, MAX_TABLES), truncated: all.length > MAX_TABLES };
}

function isTableClause(
  anchor: string,
  previous: string | undefined,
  opener: string | undefined,
): boolean {
  if (anchor === 'update') return previous === undefined || !NOT_UPDATE_STATEMENT.has(previous);
  if (anchor === 'from') {
    // IS [NOT] DISTINCT FROM, and FROM as function-argument syntax.
    return previous !== 'distinct' && !(opener && FROM_ARGUMENT_FUNCTIONS.has(opener));
  }
  return true;
}

/** The table name following the anchor at `anchor`, or undefined if none. */
function tableNameAfter(anchor: number, tokens: string[], words: string[]): string | undefined {
  // TABLE and ONLY are keywords here only when a name (or the `?` of a
  // non-simple quoted name) follows; otherwise they are the name.
  const nameFollows = (at: number): boolean => tokens[at] === '?' || WORD.test(tokens[at] ?? '');
  let i = anchor + 1;
  if (words[anchor] === 'truncate' && words[i] === 'table' && nameFollows(i + 1)) i += 1;
  if (words[i] === 'only' && nameFollows(i + 1)) i += 1;
  if (!WORD.test(tokens[i] ?? '') || NOT_A_TABLE.has(words[i]!)) return undefined;
  let name = tokens[i]!;
  i += 1;
  while (tokens[i] === '.') {
    while (tokens[i] === '.') {
      name += '.';
      i += 1;
    }
    if (!WORD.test(tokens[i] ?? '')) return undefined; // a part is not a simple name
    name += tokens[i]!;
    i += 1;
  }
  const isCall = tokens[i] === '(' && !TABLE_HINTS.has(words[i + 1] ?? '');
  if (isCall && (words[anchor] === 'from' || words[anchor] === 'join')) return undefined;
  return name;
}

/** CTE alias names of a tokenized `WITH ...` query; empty otherwise. Finds
 *  `alias AS (` / `alias (cols) AS [NOT] [MATERIALIZED] (`. */
function collectCteAliases(words: string[]): Set<string> {
  const aliases = new Set<string>();
  if (words[0] !== 'with') return aliases;
  let columnListAt = -1; // latest open paren
  for (let i = 1; i < words.length; i += 1) {
    if (words[i] === '(') columnListAt = i;
    if (words[i] !== 'as') continue;
    let body = i + 1;
    if (words[body] === 'not') body += 1;
    if (words[body] === 'materialized') body += 1;
    if (words[body] !== '(') continue;
    const alias = words[(words[i - 1] === ')' ? columnListAt : i) - 1];
    if (alias !== undefined && WORD.test(alias)) aliases.add(alias);
  }
  return aliases;
}
