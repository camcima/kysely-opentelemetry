/**
 * Per-database lexical rules for the SQL text scanner. Getting these wrong
 * is a privacy bug, not a cosmetic one: a scanner that misplaces a string
 * literal's end reads the NEXT literal's contents as code and emits them in
 * the fingerprint and sanitized text.
 */
export interface SqlLexicon {
  /**
   * What a backslash inside a single-quoted string does:
   * - `escape`: always escapes the next character (MySQL default).
   * - `literal`: never special ('C:\' is a complete string).
   * - `e-strings`: escapes only inside `E'...'` strings; ordinary strings
   *   are literal (Postgres with standard_conforming_strings = on, the
   *   default since 9.1 and what Kysely's Postgres compiler assumes).
   * - `ambiguous`: the dialect is unknown, so the literal's end cannot be
   *   placed safely; the scanner blanks to end of input (fail closed).
   */
  readonly backslash: 'escape' | 'literal' | 'e-strings' | 'ambiguous';
  /**
   * What `"..."` delimits:
   * - `identifier`: standard SQL (Postgres, SQLite, SQL Server); kept
   *   verbatim so fingerprints and table extraction see the name.
   * - `string`: a string literal (MySQL/MariaDB without ANSI_QUOTES, the
   *   default); scrubbed like a single-quoted literal, backslash rules
   *   included. Kysely's MySQL compiler quotes identifiers with backticks,
   *   so builder queries never rely on `"` identifiers there.
   */
  readonly doubleQuote: 'identifier' | 'string';
  /**
   * What an inner `/*` does inside a block comment: `nest` needs its own
   * closer (`/* a /* b *\/ still comment *\/`), `flat` is plain comment text.
   * `ambiguous`: the comment's end cannot be placed, so the scanner blanks to
   * end of input.
   */
  readonly blockComments: 'nest' | 'flat' | 'ambiguous';
  /**
   * Which `--` starts a line comment, and what ends one:
   * - `standard`: every `--`, up to a newline.
   * - `carriage-return`: every `--`, up to a newline or a carriage return
   *   (Postgres).
   * - `spaced`: only `--` followed by whitespace or a control character;
   *   `5--1` is two minus signs (MySQL).
   * - `ambiguous`: could be any of these. Where they disagree in a way that
   *   changes how later text is read, the scanner blanks to end of input.
   */
  readonly dashComments: 'standard' | 'carriage-return' | 'spaced' | 'ambiguous';
  /**
   * What `#` starts: a line `comment` (MySQL), or `none`, where it is an
   * operator or a temp-table prefix and must not be stripped. `ambiguous`
   * treats it as a comment, but blanks to end of input when the comment holds
   * anything that could open a region under the operator reading.
   */
  readonly hashComments: 'comment' | 'none' | 'ambiguous';
  /**
   * What `[...]` delimits:
   * - `identifier`: a quoted identifier (SQL Server, SQLite), `]]` escaping
   *   `]`; kept verbatim like `"..."`.
   * - `none`: nothing. `[` is an operator (Postgres array constructors and
   *   subscripts, `prefs['key']`), so its contents are ordinary code whose
   *   string literals must be scrubbed.
   * - `opaque`: could be either, so the whole region is treated like a
   *   literal: never copied out verbatim. Only a simple bare name inside it
   *   is still unquoted for table extraction.
   */
  readonly brackets: 'identifier' | 'none' | 'opaque';
}

export const LEXICONS = {
  postgresql: {
    backslash: 'e-strings',
    blockComments: 'nest',
    dashComments: 'carriage-return',
    hashComments: 'none',
    doubleQuote: 'identifier',
    brackets: 'none',
  },
  mysql: {
    backslash: 'escape',
    blockComments: 'flat',
    dashComments: 'spaced',
    hashComments: 'comment',
    doubleQuote: 'string',
    brackets: 'none',
  },
  sqlite: {
    backslash: 'literal',
    blockComments: 'flat',
    dashComments: 'standard',
    hashComments: 'none',
    doubleQuote: 'identifier',
    brackets: 'identifier',
  },
  mssql: {
    backslash: 'literal',
    blockComments: 'nest',
    dashComments: 'standard',
    hashComments: 'none',
    doubleQuote: 'identifier',
    brackets: 'identifier',
  },
  /** Fail closed: where two databases would place the end of a comment or
   *  literal differently, blank to end of input. Picking one reading is not
   *  enough, since resuming inside another database's literal exposes it.
   *  Double quotes stay identifiers (the SQL standard), since scrubbing them
   *  would break fingerprints and table extraction for every unrecognized
   *  standard-SQL database. Brackets are opaque: keeping them verbatim would
   *  leak a Postgres subscript's literals, and ignoring them would misread a
   *  quote inside a T-SQL identifier as a string start. */
  unknown: {
    backslash: 'ambiguous',
    blockComments: 'ambiguous',
    dashComments: 'ambiguous',
    hashComments: 'ambiguous',
    doubleQuote: 'identifier',
    brackets: 'opaque',
  },
} as const satisfies Record<string, SqlLexicon>;

const BY_DB_SYSTEM: Readonly<Record<string, SqlLexicon>> = {
  postgresql: LEXICONS.postgresql,
  mysql: LEXICONS.mysql,
  mariadb: LEXICONS.mysql,
  sqlite: LEXICONS.sqlite,
  'microsoft.sql_server': LEXICONS.mssql,
};

/** Lexical rules for an OTel `db.system.name`; unknown systems fail closed. */
export function lexiconFor(dbSystem: string): SqlLexicon {
  return Object.hasOwn(BY_DB_SYSTEM, dbSystem) ? BY_DB_SYSTEM[dbSystem]! : LEXICONS.unknown;
}
