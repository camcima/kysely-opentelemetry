import { LEXICONS, type SqlLexicon } from './lexicon.js';

/**
 * Replaces SQL comments, string literals, and quoted identifiers with spaces,
 * preserving length and the position of every unmasked character, so
 * downstream scanners (verb detection, table extraction, paren-depth
 * tracking) can run plain regexes over the result without being fooled by
 * quoted or commented content.
 *
 * Masked constructs: `-- line` comments, slash-star block comments, `'...'`
 * string literals (`''` doubling), `"..."` and `` `...` `` quoted
 * identifiers, and `$tag$...$tag$` dollar-quoted strings. Syntax that
 * differs per database — backslash escapes in strings, Postgres `E'...'`
 * strings, nested block comments, `--` and `#` comment rules, and what `[...]`
 * delimits — follows the given SqlLexicon; the default is the
 * fail-closed unknown lexicon. An unterminated construct is always blanked to
 * the end of the input — conservative and fail-closed: better to see less
 * than to misread (or leak) whatever follows.
 *
 * `scrubSqlText` shares the same scanner but blanks only comments, replaces
 * each string literal (and opaque bracket region) with `?`, and keeps
 * identifiers and code verbatim.
 * `maskSqlTextUnquotingIdentifiers` blanks comments and strings but replaces
 * a quoted identifier holding one simple name with that bare name (dropping
 * the quotes), so the raw-SQL table scanner can see `FROM "orders"`; it does
 * NOT preserve length. Unterminated regions are blanked to end of input in
 * every mode, so a comment (or anything else) trailing an unterminated
 * string, identifier, or dollar-quote can never leak through.
 */
// Postgres tags follow unquoted-identifier rules (minus `$`), and every
// non-ASCII character counts as a letter there.
const DOLLAR_TAG = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

/** One bare SQL name: what a quoted identifier must contain to be unquoted. */
const SIMPLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Names that, emitted bare, could fabricate a table-clause anchor for the
 *  raw-SQL table scanner (`SELECT "join" x FROM t` must not read as a JOIN).
 *  Identifiers with these names stay blanked instead of unquoted. */
const TABLE_CLAUSE_KEYWORDS = new Set(['from', 'join', 'into', 'update', 'only', 'truncate']);

/** `opaque`: a `[...]` region under a lexicon that cannot tell whether it is
 *  an identifier or code (see SqlLexicon.brackets). */
type SqlRegion = 'comment' | 'string' | 'identifier' | 'opaque';

type RegionAction = 'blank' | 'keep' | 'unquote' | 'placeholder';

/** How a backslash inside one quoted region behaves (see SqlLexicon). */
type BackslashMode = 'escape' | 'literal' | 'ambiguous';

const WORD_CHAR = /[A-Za-z0-9_$]/;

/** Characters an unquoted identifier may contain, and start with. Postgres
 *  treats every non-ASCII character as a letter. */
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
const IDENT_START = /[A-Za-z_\u0080-\uffff]/;

/** Inside an opaque `[...]` region or an ambiguous line comment, text that
 *  could open a string, comment or nested region under the other reading. */
const COULD_OPEN_REGION = /['"`$[]|\/\*/;

export function maskSqlText(sql: string, lexicon: SqlLexicon = LEXICONS.unknown): string {
  return transformSql(sql, lexicon, () => 'blank');
}

/** Blanks comments (to spaces) and replaces each terminated string literal —
 *  including dollar-quoted and `E'...'` strings — with `?`; quoted
 *  identifiers and code pass through verbatim. Comment markers inside quoted
 *  regions are never treated as comments. An unterminated string,
 *  identifier, or dollar-quote is blanked to end of input (fail-closed), so
 *  any trailing content — including what looks like a comment — can never
 *  leak through. */
export function scrubSqlText(sql: string, lexicon: SqlLexicon = LEXICONS.unknown): string {
  return transformSql(sql, lexicon, (region) =>
    region === 'comment'
      ? 'blank'
      : region === 'string' || region === 'opaque'
        ? 'placeholder'
        : 'keep',
  );
}

/** Like maskSqlText, but a quoted identifier containing one simple,
 *  non-keyword name is replaced by that bare name (quotes dropped) so the
 *  raw-SQL table scanner can extract `FROM "orders"`. Any other identifier
 *  content, and every string literal, becomes a `?` sentinel (non-whitespace,
 *  so a scanner's \s+ can never bridge the gap to the next keyword). Output
 *  length is NOT preserved; callers must scan the transformed string only,
 *  never map positions back. */
export function maskSqlTextUnquotingIdentifiers(
  sql: string,
  lexicon: SqlLexicon = LEXICONS.unknown,
): string {
  // An opaque bracket region is unquoted too: only a lone simple name is
  // ever emitted, and that is a name, never a literal.
  return transformSql(sql, lexicon, (region) =>
    region === 'identifier' || region === 'opaque'
      ? 'unquote'
      : region === 'string'
        ? 'placeholder'
        : 'blank',
  );
}

function transformSql(
  sql: string,
  lexicon: SqlLexicon,
  actionFor: (region: SqlRegion) => RegionAction,
): string {
  const stringBackslash: BackslashMode =
    lexicon.backslash === 'escape' || lexicon.backslash === 'ambiguous'
      ? lexicon.backslash
      : 'literal';
  const out: string[] = [];
  // Where the run of identifier characters ending just before `i` starts, or
  // -1 if there is none. Only plain code extends a run; any region ends it.
  let runStart = -1;
  let i = 0;
  while (i < sql.length) {
    const start = i;
    const ch = sql[i]!;
    const next = sql[i + 1];
    // `$` is legal inside identifiers (a$b$c, café$x) on every supported
    // database, and Postgres never opens a dollar-quote inside one. After a
    // number or a $n parameter (1$$...$$, $1$a$...$a$) it still can.
    const dollarTag =
      ch === '$' && !(runStart !== -1 && IDENT_START.test(sql[runStart]!))
        ? DOLLAR_TAG.exec(sql.slice(i))?.[0]
        : undefined;
    if (
      ch === '-' &&
      next === '-' &&
      (lexicon.dashComments !== 'spaced' || isBlankOrControl(sql, i + 2))
    ) {
      i = emit(sql, out, i, dashCommentEnd(sql, i, lexicon.dashComments), actionFor('comment'));
    } else if (ch === '#' && lexicon.hashComments !== 'none') {
      const end = sql.indexOf('\n', i + 1);
      const ambiguous =
        lexicon.hashComments === 'ambiguous' && COULD_OPEN_REGION.test(sql.slice(i + 1, end));
      i = emit(sql, out, i, ambiguous ? -1 : end, actionFor('comment'));
    } else if (ch === '/' && next === '*') {
      const end = blockCommentEnd(sql, i, lexicon.blockComments);
      i = emit(sql, out, i, end, actionFor('comment'));
    } else if (ch === "'") {
      i = emitQuoted(sql, out, i, i, stringBackslash, actionFor('string'));
    } else if (
      (ch === 'E' || ch === 'e') &&
      next === "'" &&
      lexicon.backslash === 'e-strings' &&
      !WORD_CHAR.test(sql[i - 1] ?? '')
    ) {
      // Postgres escape string: the E prefix belongs to the literal, and
      // backslash escapes apply only here. `date'...'` is not one (the e
      // ends an identifier), hence the word-boundary check.
      i = emitQuoted(sql, out, i, i + 1, 'escape', actionFor('string'));
    } else if (ch === '"' && lexicon.doubleQuote === 'string') {
      // MySQL default mode: "..." is a string literal, with the same
      // backslash rules as '...'.
      i = emitQuoted(sql, out, i, i, stringBackslash, actionFor('string'));
    } else if (ch === '"' || ch === '`') {
      i = emitQuoted(sql, out, i, i, 'literal', actionFor('identifier'));
    } else if (ch === '[' && lexicon.brackets !== 'none') {
      // MSSQL escapes ']' inside a bracket identifier by doubling it.
      let close = sql.indexOf(']', i + 1);
      while (close !== -1 && sql[close + 1] === ']') close = sql.indexOf(']', close + 2);
      const region = lexicon.brackets === 'identifier' ? 'identifier' : 'opaque';
      // Opaque: if the region holds a quote, `$` or `[`, the `]` it ends at
      // may sit inside a string or nested subscript under the other reading,
      // and the quotes after it would pair differently. Fail closed.
      const ambiguous =
        region === 'opaque' && close !== -1 && COULD_OPEN_REGION.test(sql.slice(i + 1, close));
      i = emit(sql, out, i, close === -1 || ambiguous ? -1 : close + 1, actionFor(region));
    } else if (dollarTag) {
      const close = sql.indexOf(dollarTag, i + dollarTag.length);
      i = emit(sql, out, i, close === -1 ? -1 : close + dollarTag.length, actionFor('string'));
    } else {
      out.push(ch);
      i += 1;
      runStart = !IDENT_CHAR.test(ch) ? -1 : runStart === -1 ? start : runStart;
      continue;
    }
    runStart = -1;
  }
  return out.join('');
}

/** MySQL's test for the character after `--`; end of input counts too. */
function isBlankOrControl(sql: string, index: number): boolean {
  if (index >= sql.length) return true;
  const code = sql.charCodeAt(index);
  return code <= 0x20 || code === 0x7f;
}

/** Position of the line break ending the `--` comment opening at `start`, or
 *  -1 when it runs to end of input or its end cannot be placed safely. */
function dashCommentEnd(sql: string, start: number, mode: SqlLexicon['dashComments']): number {
  const newline = sql.indexOf('\n', start + 2);
  if (mode === 'standard' || mode === 'spaced') return newline;
  const carriageReturn = sql.indexOf('\r', start + 2);
  const first =
    carriageReturn !== -1 && (newline === -1 || carriageReturn < newline)
      ? carriageReturn
      : newline;
  if (mode === 'carriage-return') return first;
  // Ambiguous. A lone \r ends the comment on some databases only (\r\n ends
  // it on all of them), and an unspaced `--` may not be a comment at all.
  const loneReturn = first !== newline && first + 1 !== newline;
  const maybeCode = !isBlankOrControl(sql, start + 2);
  if (loneReturn || (maybeCode && COULD_OPEN_REGION.test(sql.slice(start + 2, first)))) return -1;
  return first;
}

/** End (exclusive) of the block comment opening at `start`, or -1 when it is
 *  unterminated or its end cannot be placed safely. */
function blockCommentEnd(sql: string, start: number, mode: SqlLexicon['blockComments']): number {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length) {
    if (sql[i] === '*' && sql[i + 1] === '/') {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
    } else if (mode !== 'flat' && sql[i] === '/' && sql[i + 1] === '*') {
      if (mode === 'ambiguous') return -1;
      depth += 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return -1;
}

/** Emits [from, to) — or to end of input when `to` is -1 — according to
 *  `action`; returns the next scan position. An unterminated region
 *  (`to === -1`) is always blanked regardless of the action (fail closed) so
 *  a comment/PII trailing an unterminated string, identifier, or
 *  dollar-quote can never leak through a verbatim-copy or unquote path.
 *  'unquote' assumes single-character delimiters on both ends, which holds
 *  for every region routed to it (quote pairs and brackets — never comments
 *  or dollar-quotes). */
function emit(sql: string, out: string[], from: number, to: number, action: RegionAction): number {
  const end = to === -1 ? sql.length : to;
  if (to === -1 || action === 'blank') {
    out.push(' '.repeat(end - from));
  } else if (action === 'keep') {
    out.push(sql.slice(from, end));
  } else if (action === 'placeholder') {
    out.push('?');
  } else {
    const content = sql.slice(from + 1, end - 1);
    if (SIMPLE_IDENTIFIER.test(content) && !TABLE_CLAUSE_KEYWORDS.has(content.toLowerCase())) {
      out.push(content);
    } else {
      // A non-whitespace, non-word sentinel: a blank here would let a
      // scanner's \s+ bridge the gap and misread the NEXT token as a table
      // name (`FROM "my table" WHERE` must not extract WHERE).
      out.push('?');
    }
  }
  return end;
}

/** Scans a quoted region whose opening quote is at `quoteAt` (the region
 *  itself starts at `start`, earlier when a prefix like `E` belongs to it),
 *  honoring doubled-quote escapes and the given backslash mode. An
 *  `ambiguous` backslash means the literal's end cannot be placed safely, so
 *  the rest of the input is treated as unterminated (blanked, fail closed). */
function emitQuoted(
  sql: string,
  out: string[],
  start: number,
  quoteAt: number,
  backslash: BackslashMode,
  action: RegionAction,
): number {
  const quote = sql[quoteAt];
  let i = quoteAt + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '\\' && backslash !== 'literal') {
      if (backslash === 'ambiguous') break;
      i += 2;
    } else if (ch === quote) {
      if (sql[i + 1] === quote) {
        i += 2; // doubled quote is an escaped quote, not a terminator
      } else {
        return emit(sql, out, start, i + 1, action);
      }
    } else {
      i += 1;
    }
  }
  return emit(sql, out, start, -1, action); // unterminated or ambiguous: blank to end
}
