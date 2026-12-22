import {
  DummyDriver,
  Kysely,
  MssqlQueryCompiler,
  MysqlQueryCompiler,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SqliteQueryCompiler,
  type QueryCompiler,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { fingerprintSql } from '../../src/analysis/fingerprint.js';
import { LEXICONS } from '../../src/analysis/lexicon.js';

describe('fingerprintSql', () => {
  it('replaces string literals', () => {
    expect(fingerprintSql("SELECT * FROM users WHERE email = 'bob@example.com'")).toBe(
      'SELECT * FROM users WHERE email = ?',
    );
  });

  it('handles escaped quotes inside strings', () => {
    expect(fingerprintSql("SELECT * FROM t WHERE name = 'O''Brien'")).toBe(
      'SELECT * FROM t WHERE name = ?',
    );
  });

  it('scrubs backslash-escaped quotes (MySQL) without leaking', () => {
    expect(fingerprintSql("SELECT * FROM t WHERE name = 'O\\'Brien'", LEXICONS.mysql)).toBe(
      'SELECT * FROM t WHERE name = ?',
    );
    expect(
      fingerprintSql("INSERT INTO t (pw) VALUES ('p\\'ssw0rd123secret')", LEXICONS.mysql),
    ).toBe('INSERT INTO t (pw) VALUES (?)');
  });

  it('leaves double-quoted text intact (identifiers in postgres/sqlite)', () => {
    expect(fingerprintSql('SELECT * FROM "orders" WHERE id = 1')).toBe(
      'SELECT * FROM "orders" WHERE id = ?',
    );
  });

  it('replaces dollar-quoted strings (tagged and untagged)', () => {
    expect(fingerprintSql('SELECT $$secret value$$')).toBe('SELECT ?');
    expect(fingerprintSql('SELECT $tag$ nested $$ inside $tag$')).toBe('SELECT ?');
  });

  it('replaces numeric, hex and uuid literals', () => {
    expect(fingerprintSql('SELECT * FROM t WHERE a = 42 AND b = 3.14 AND c = 0xDEADbeef')).toBe(
      'SELECT * FROM t WHERE a = ? AND b = ? AND c = ?',
    );
    expect(fingerprintSql("WHERE id = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'")).toBe(
      'WHERE id = ?',
    );
    expect(fingerprintSql('WHERE id = a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11')).toBe('WHERE id = ?');
  });

  it('replaces binary, octal and digit-separated numeric literals', () => {
    expect(fingerprintSql('WHERE a = 0b1010 AND b = 0o755 AND c = 0B11 AND d = 0O17')).toBe(
      'WHERE a = ? AND b = ? AND c = ? AND d = ?',
    );
    expect(fingerprintSql('WHERE a = 1_000_000 AND b = 0x_FF_FF AND c = 1_000.000_5')).toBe(
      'WHERE a = ? AND b = ? AND c = ?',
    );
    expect(fingerprintSql('WHERE a = 0b1010_1010 AND b = 1_5e1_0')).toBe('WHERE a = ? AND b = ?');
  });

  it('does not mangle identifiers that look like number prefixes', () => {
    expect(fingerprintSql('SELECT t_1, col_0b1, x0o7 FROM t2_3')).toBe(
      'SELECT t_1, col_0b1, x0o7 FROM t2_3',
    );
  });

  it('normalizes positional placeholders to ?', () => {
    expect(fingerprintSql('SELECT * FROM orders WHERE id = $1 AND status = $2')).toBe(
      'SELECT * FROM orders WHERE id = ? AND status = ?',
    );
    expect(fingerprintSql('SELECT * FROM orders WHERE id = @p1')).toBe(
      'SELECT * FROM orders WHERE id = ?',
    );
  });

  it('leaves ? placeholders intact', () => {
    expect(fingerprintSql('SELECT * FROM orders WHERE id = ?')).toBe(
      'SELECT * FROM orders WHERE id = ?',
    );
  });

  it('collapses IN lists of placeholders and literals', () => {
    expect(fingerprintSql('WHERE id IN (1, 2, 3)')).toBe('WHERE id IN (?)');
    expect(fingerprintSql('WHERE id IN ($1, $2, $3)')).toBe('WHERE id IN (?)');
    expect(fingerprintSql('WHERE id in (?,?,?)')).toBe('WHERE id IN (?)');
  });

  it('does not mangle identifiers containing digits', () => {
    expect(fingerprintSql('SELECT col1 FROM table2')).toBe('SELECT col1 FROM table2');
  });

  it('normalizes whitespace', () => {
    expect(fingerprintSql('SELECT *\n  FROM   orders\n WHERE id = 1')).toBe(
      'SELECT * FROM orders WHERE id = ?',
    );
  });

  it('does not catastrophically backtrack on an unterminated quote with backslashes', () => {
    const evil = "SELECT '" + '\\'.repeat(100);
    const start = performance.now();
    const result = fingerprintSql(evil);
    expect(performance.now() - start).toBeLessThan(500);
    expect(typeof result).toBe('string');
  });
});

describe('comment stripping', () => {
  it('removes line comments and their PII content', () => {
    expect(
      fingerprintSql('SELECT * FROM users WHERE id = 1 -- customer_email=alice@example.com'),
    ).toBe('SELECT * FROM users WHERE id = ?');
  });

  it('removes block comments and their content', () => {
    expect(fingerprintSql('SELECT 1 /* trace=abc123, request=xyz */ FROM t')).toBe(
      'SELECT ? FROM t',
    );
  });

  it('produces identical fingerprints regardless of comment content (grouping stability)', () => {
    const a = fingerprintSql('SELECT * FROM t WHERE id = $1 /* req=aaa111 */');
    const b = fingerprintSql('SELECT * FROM t WHERE id = $1 /* req=bbb222 */');
    expect(a).toBe(b);
    expect(a).toBe('SELECT * FROM t WHERE id = ?');
  });

  it('does not treat comment markers inside string literals as comments', () => {
    expect(fingerprintSql("SELECT '--keep', col FROM t")).toBe('SELECT ?, col FROM t');
    expect(fingerprintSql("SELECT '/* keep */', col FROM t")).toBe('SELECT ?, col FROM t');
  });

  it('preserves double-quoted identifiers containing comment markers', () => {
    expect(fingerprintSql('SELECT "a--b" FROM t')).toBe('SELECT "a--b" FROM t');
  });

  it('removes an unterminated block comment to end of input', () => {
    expect(fingerprintSql('SELECT 1 /* oops')).toBe('SELECT ?');
  });

  it('handles comments adjacent to literals', () => {
    expect(fingerprintSql("SELECT 'a'/* tag */ FROM t WHERE x = 1-- trailing")).toBe(
      'SELECT ? FROM t WHERE x = ?',
    );
  });

  it('does not leak comments trailing an unterminated dollar-quote (fail closed)', () => {
    const out = fingerprintSql('SELECT 1 WHERE x = $foo$ -- email=alice@example.com');
    expect(out).not.toContain('alice@example.com');
  });
});

describe('a misread comment never exposes a later literal', () => {
  const literal = "'line1\nSECRET'";

  it('mysql: -- without a following space is two minus signs', () => {
    expect(fingerprintSql(`SELECT 5--1, ${literal}`, LEXICONS.mysql)).toBe('SELECT ?--?, ?');
    expect(fingerprintSql('SELECT 1 -- note\n, 2 --\n', LEXICONS.mysql)).toBe('SELECT ? , ?');
  });

  it('postgres: a carriage return ends a line comment', () => {
    expect(fingerprintSql(`SELECT 1 -- c\r, ${literal}`, LEXICONS.postgresql)).toBe('SELECT ? , ?');
  });

  it.each([
    ['# as an operator', `SELECT a # 1, ${literal}`],
    ['-- as two minus signs', `SELECT 5--1, ${literal}`],
    ['a carriage return inside a comment', `SELECT 1 -- c\r, ${literal}`],
    ['# before a block comment', 'SELECT a # 1 /* x\nSECRET */'],
    ['nested block comments', "SELECT 1 /* a /* b */, '*/ SECRET'"],
  ])('unknown database: cuts off at an ambiguous comment: %s', (_name, text) => {
    expect(fingerprintSql(text)).not.toContain('SECRET');
  });

  it('unknown database: unambiguous comments do not cut the query off', () => {
    expect(fingerprintSql("SELECT 1 -- don't stop\r\n, 2 # note\nFROM t /* x */ WHERE a = 1")).toBe(
      'SELECT ? , ? FROM t WHERE a = ?',
    );
  });
});

describe('dialect-aware literal and comment scrubbing', () => {
  const secret = 'private@example.com';

  it('postgres: a literal ending in a backslash does not expose the next literal', () => {
    // Regression: MySQL escape rules applied to Postgres consumed 'C:\\' AND
    // name = ' as one literal and emitted the next literal's content as code.
    expect(
      fingerprintSql(
        `SELECT * FROM t WHERE path = 'C:\\' AND name = '${secret}'`,
        LEXICONS.postgresql,
      ),
    ).toBe('SELECT * FROM t WHERE path = ? AND name = ?');
  });

  it("postgres: E'' strings are one placeholder, with no stray E", () => {
    expect(fingerprintSql(`SELECT E'it\\'s', '${secret}'`, LEXICONS.postgresql)).toBe(
      'SELECT ?, ?',
    );
  });

  it('unknown dialect: an ambiguous backslash literal truncates rather than leaks', () => {
    expect(fingerprintSql(`SELECT * FROM t WHERE path = 'C:\\' AND name = '${secret}'`)).toBe(
      'SELECT * FROM t WHERE path =',
    );
  });

  it('postgres: nested block comments are stripped whole', () => {
    expect(fingerprintSql(`SELECT 1 /* outer /* inner */ ${secret} */`, LEXICONS.postgresql)).toBe(
      'SELECT ?',
    );
  });

  it('mysql: # comments are stripped', () => {
    expect(fingerprintSql(`SELECT 1 # ${secret}`, LEXICONS.mysql)).toBe('SELECT ?');
  });

  it('mysql: double-quoted string literals are scrubbed', () => {
    // Without ANSI_QUOTES (the MySQL default), "..." delimits a string.
    expect(fingerprintSql(`SELECT * FROM t WHERE token = "${secret}"`, LEXICONS.mysql)).toBe(
      'SELECT * FROM t WHERE token = ?',
    );
  });

  it('mysql: a backslash-escaped double quote does not end the literal early', () => {
    expect(fingerprintSql(`SELECT * FROM t WHERE a = "it\\"s ${secret}"`, LEXICONS.mysql)).toBe(
      'SELECT * FROM t WHERE a = ?',
    );
  });

  it('mysql: backtick identifiers stay intact', () => {
    expect(fingerprintSql('SELECT * FROM `orders` WHERE id = 1', LEXICONS.mysql)).toBe(
      'SELECT * FROM `orders` WHERE id = ?',
    );
  });

  it('postgres, sqlite, mssql: double-quoted identifiers stay intact', () => {
    for (const lexicon of [LEXICONS.postgresql, LEXICONS.sqlite, LEXICONS.mssql]) {
      expect(fingerprintSql('SELECT * FROM "orders" WHERE id = 1', lexicon)).toBe(
        'SELECT * FROM "orders" WHERE id = ?',
      );
    }
  });

  it('postgres: # stays an operator', () => {
    expect(fingerprintSql('SELECT a # b FROM t', LEXICONS.postgresql)).toBe('SELECT a # b FROM t');
  });

  it('grouping is independent of literal values and comment contents', () => {
    const pg = (v: string, tag: string) =>
      fingerprintSql(
        `SELECT 1 /* a /* ${tag} */ */ FROM t WHERE p = 'C:\\' AND n = '${v}'`,
        LEXICONS.postgresql,
      );
    expect(pg('alice', 'req=1')).toBe(pg('bob', 'req=2'));
    const my = (v: string, tag: string) =>
      fingerprintSql(`SELECT 1 # ${tag}\nFROM t WHERE p = 'a\\'b' AND n = '${v}'`, LEXICONS.mysql);
    expect(my('alice', 'req=1')).toBe(my('bob', 'req=2'));
  });
});

describe('fingerprints do not depend on list or batch size', () => {
  // Only the query compiler matters for the SQL text; nothing is executed.
  const compiling = (compiler: QueryCompiler) =>
    new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => compiler,
      },
    });
  const dbs = {
    postgresql: compiling(new PostgresQueryCompiler()),
    mysql: compiling(new MysqlQueryCompiler()),
    sqlite: compiling(new SqliteQueryCompiler()),
    mssql: compiling(new MssqlQueryCompiler()),
  };
  const ids = (n: number) => Array.from({ length: n }, (_, i) => i);

  describe.each(['postgresql', 'mysql', 'sqlite', 'mssql'] as const)('%s', (name) => {
    it('groups IN lists of any length', () => {
      const print = (n: number) =>
        fingerprintSql(
          dbs[name].selectFrom('orders').selectAll().where('id', 'in', ids(n)).compile().sql,
          LEXICONS[name],
        );
      expect(print(1)).toMatch(/ IN \(\?\)$/);
      expect(print(3)).toBe(print(1));
    });

    it('groups batch inserts of any row count', () => {
      const print = (n: number) => {
        const rows = ids(n).map((i) => ({ a: i, b: i }));
        return fingerprintSql(
          dbs[name].insertInto('orders').values(rows).compile().sql,
          LEXICONS[name],
        );
      };
      expect(print(1)).toMatch(/ values \(\?, \?\)$/);
      expect(print(3)).toBe(print(1));
    });
  });

  it('groups IN lists of tuples', () => {
    expect(fingerprintSql('WHERE (a, b) IN (($1, $2), ($3, $4))')).toBe('WHERE (a, b) IN ((?, ?))');
    expect(fingerprintSql('WHERE (a, b) in ((1, 2))')).toBe('WHERE (a, b) IN ((?, ?))');
  });

  it('keeps rows with expressions distinct', () => {
    expect(fingerprintSql('INSERT INTO t VALUES (1, DEFAULT), (2, now())')).toBe(
      'INSERT INTO t VALUES (?, DEFAULT), (?, now())',
    );
  });
});
