/**
 * SQL normalization. Kysely parameterizes all builder values, so literal
 * scrubbing here is defense-in-depth for sql.raw / sql.lit fragments.
 *
 * Comments and string literals are handled first by `scrubSqlText` — the
 * same dialect-aware scanner as `maskSqlText` — so query-tagging comments
 * (trace/request IDs, sqlcommenter) never reach the fingerprint, sanitized
 * text, or hash, and a literal's end is placed by the database's own rules
 * (Postgres 'C:\' is complete; MySQL 'it\'s' is one literal). One scanner
 * means comment and literal boundaries can never disagree. The regexes below
 * then only see code. Order matters: placeholders before numbers ($1 must
 * not be half-eaten by the numeric rule).
 */
// Double-quoted text follows the lexicon: on MySQL/MariaDB (default mode) it
// is a string literal and is scrubbed; elsewhere it delimits identifiers
// (e.g. "orders") and is kept, since scrubbing would corrupt the fingerprint
// and table extraction.

import { LEXICONS, type SqlLexicon } from './lexicon.js';
import { scrubSqlText } from './sql-text.js';

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
// Hex, binary and octal (0x/0b/0o) and `_` digit separators (PostgreSQL 16+,
// SQLite 3.46+). An unscrubbed form survives to the fingerprint verbatim.
const BASED_NUMBER = /\b0(?:x[0-9a-f_]+|b[01_]+|o[0-7_]+)\b/gi;
// $1 (Postgres), @1 (Kysely's SQL Server compiler) and @p1.
const PLACEHOLDER = /\$\d+|@p?\d+\b/gi;
const NUMBER = /\b\d[\d_]*(?:\.\d[\d_]*)?(?:e[+-]?\d[\d_]*)?\b/gi;
const IN_LIST = /\bIN\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/gi;
const WHITESPACE = /\s+/g;
// Runs after whitespace is collapsed. Batch size and tuple-list length are
// data, not query shape, so repeated placeholder rows become one.
const TUPLE = String.raw`\( ?\?(?: ?, ?\?)* ?\)`;
const VALUES_ROWS = new RegExp(String.raw`\b(VALUES ?${TUPLE})(?: ?, ?${TUPLE})+`, 'gi');
const IN_TUPLES = new RegExp(String.raw`\bIN ?\( ?(${TUPLE})(?: ?, ?${TUPLE})* ?\)`, 'gi');

export function fingerprintSql(sql: string, lexicon: SqlLexicon = LEXICONS.unknown): string {
  return scrubSqlText(sql, lexicon)
    .replace(UUID, '?')
    .replace(BASED_NUMBER, '?')
    .replace(PLACEHOLDER, '?')
    .replace(NUMBER, '?')
    .replace(IN_LIST, 'IN (?)')
    .replace(WHITESPACE, ' ')
    .replace(VALUES_ROWS, '$1')
    .replace(IN_TUPLES, 'IN ($1)')
    .trim();
}
