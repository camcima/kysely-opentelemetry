import { describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { LEXICONS } from '../../src/analysis/lexicon.js';
import { extractTables, extractTablesFromRawSql } from '../../src/analysis/tables.js';
import { compile, db } from '../helpers/compile.js';

describe('extractTables', () => {
  it('extracts the FROM table', () => {
    const cq = compile((db) => db.selectFrom('orders').selectAll());
    expect(extractTables(cq.query).tables).toEqual(['orders']);
  });

  it('extracts join tables in first-seen order, deduped', () => {
    const cq = compile((db) =>
      db
        .selectFrom('orders')
        .innerJoin('customers', 'customers.id', 'orders.customer_id')
        .leftJoin('customers as c2', 'c2.id', 'orders.customer_id')
        .selectAll(),
    );
    expect(extractTables(cq.query).tables).toEqual(['orders', 'customers']);
  });

  it('extracts tables from subqueries and CTEs', () => {
    const cq = compile((db) =>
      db
        .with('recent', (qb) => qb.selectFrom('events').selectAll())
        .selectFrom('recent')
        .selectAll(),
    );
    expect(extractTables(cq.query).tables).toContain('events');
  });

  it('qualifies schema-prefixed tables', () => {
    const cq = compile((db) => db.selectFrom('archive.orders').selectAll());
    expect(extractTables(cq.query).tables).toEqual(['archive.orders']);
  });

  it('extracts insert/update/delete targets', () => {
    const ins = compile((db) => db.insertInto('orders').values({ id: 1 }));
    expect(extractTables(ins.query).tables).toEqual(['orders']);
    const upd = compile((db) => db.updateTable('users').set({ id: 1 }));
    expect(extractTables(upd.query).tables).toEqual(['users']);
  });

  it('caps at 20 tables and flags truncation', () => {
    const cq = compile((db) => {
      let qb = db.selectFrom('t0').selectAll();
      for (let i = 1; i < 30; i += 1) {
        qb = qb.innerJoin(`t${i}`, `t${i}.id`, 't0.id') as typeof qb;
      }
      return qb;
    });
    const result = extractTables(cq.query);
    expect(result.tables).toHaveLength(20);
    expect(result.truncated).toBe(true);
  });

  it('reports truncated: false under the cap', () => {
    const cq = compile((db) => db.selectFrom('orders').selectAll());
    expect(extractTables(cq.query).truncated).toBe(false);
    expect(extractTablesFromRawSql('SELECT * FROM orders').truncated).toBe(false);
  });
});

describe('extractTables: bound values are opaque', () => {
  // Bound parameter values live inside the operation-node tree (insert rows
  // in PrimitiveValueListNode.values, where/sql-template values in
  // ValueNode.value). They are application data, never query structure.
  const tableShaped = { kind: 'TableNode', table: { identifier: { name: 'private@example.com' } } };

  it('ignores a table-shaped object in an insert row', () => {
    const cq = compile((k) => k.insertInto('events').values({ payload: tableShaped }));
    expect(extractTables(cq.query).tables).toEqual(['events']);
  });

  it('ignores a table-shaped object in a where value', () => {
    const cq = compile((k) =>
      k.selectFrom('events').selectAll().where('payload', '=', tableShaped),
    );
    expect(extractTables(cq.query).tables).toEqual(['events']);
  });

  it('ignores a table-shaped object in a sql template value but keeps sql.table()', () => {
    const cq = sql`select * from ${sql.table('events')} where payload = ${tableShaped}`.compile(db);
    expect(extractTables(cq.query).tables).toEqual(['events']);
  });

  it('still walks subqueries inside insert values', () => {
    const cq = compile((k) =>
      k.insertInto('events').values({
        user_id: k.selectFrom('users').select('id').limit(1),
      }),
    );
    expect(extractTables(cq.query).tables).toEqual(['events', 'users']);
  });

  it('never reads properties of a bound value (getters, buffers, cycles)', () => {
    let reads = 0;
    const payload: Record<string, unknown> = {
      get secret() {
        reads += 1;
        return 'x';
      },
    };
    payload['self'] = payload;
    const cq = compile((k) => k.insertInto('events').values({ payload, data: Buffer.alloc(1024) }));
    expect(extractTables(cq.query).tables).toEqual(['events']);
    expect(reads).toBe(0);
  });
});

describe('extractTablesFromRawSql', () => {
  it('finds FROM/JOIN/INTO/UPDATE targets', () => {
    expect(extractTablesFromRawSql('SELECT * FROM orders JOIN customers ON 1=1').tables).toEqual([
      'orders',
      'customers',
    ]);
    expect(extractTablesFromRawSql('INSERT INTO shipping_details VALUES (1)').tables).toEqual([
      'shipping_details',
    ]);
    expect(extractTablesFromRawSql('UPDATE public.users SET a = 1').tables).toEqual([
      'public.users',
    ]);
  });

  it('returns empty for unparsable SQL', () => {
    expect(extractTablesFromRawSql('CALL refresh()').tables).toEqual([]);
  });

  it('caps raw-SQL extraction at 20 tables and flags truncation', () => {
    const joins = Array.from({ length: 30 }, (_, i) => `JOIN t${i} ON 1=1`).join(' ');
    const result = extractTablesFromRawSql(`SELECT * FROM t_base ${joins}`);
    expect(result.tables).toHaveLength(20);
    expect(result.truncated).toBe(true);
  });

  it('excludes CTE aliases and puts main-statement tables before CTE-body tables', () => {
    const { tables } = extractTablesFromRawSql(
      'WITH agg AS (SELECT * FROM raw_events) INSERT INTO summary SELECT * FROM agg',
    );
    expect(tables).toEqual(['summary', 'raw_events']);
  });

  it('promotes a CTE-body table that the main statement also references', () => {
    // customers is first seen inside the CTE (after orders), then again at the
    // top level: it moves ahead of orders, which only the CTE body uses.
    const { tables } = extractTablesFromRawSql(
      'WITH recent AS (SELECT * FROM orders JOIN customers ON true) INSERT INTO archive SELECT * FROM customers',
    );
    expect(tables).toEqual(['archive', 'customers', 'orders']);
  });

  it('excludes all aliases of a multi-CTE query', () => {
    const { tables } = extractTablesFromRawSql(
      'WITH a AS (SELECT 1 FROM x), b AS (SELECT 2 FROM y) SELECT * FROM a JOIN b ON 1=1 JOIN z ON 1=1',
    );
    expect(tables).toEqual(['z', 'x', 'y']);
  });

  it('handles RECURSIVE and column-list CTE aliases', () => {
    const { tables } = extractTablesFromRawSql(
      'WITH RECURSIVE tree (id, parent) AS (SELECT id, parent FROM nodes) SELECT * FROM tree',
    );
    expect(tables).toEqual(['nodes']);
  });

  it('does not extract table names from comments or string literals', () => {
    expect(extractTablesFromRawSql('SELECT * FROM orders -- FROM fake_table\n').tables).toEqual([
      'orders',
    ]);
    expect(
      extractTablesFromRawSql("SELECT * FROM orders WHERE note = 'copied FROM haha'").tables,
    ).toEqual(['orders']);
  });

  it('extracts double-quoted table names, never the keyword after them', () => {
    expect(extractTablesFromRawSql('SELECT * FROM "orders" WHERE id = 1').tables).toEqual([
      'orders',
    ]);
    expect(
      extractTablesFromRawSql('SELECT * FROM "orders" JOIN "customers" ON 1=1').tables,
    ).toEqual(['orders', 'customers']);
  });

  it('mysql: a double-quoted region is a string literal, never a table name', () => {
    expect(
      extractTablesFromRawSql('SELECT * FROM "orders" WHERE id = 1', LEXICONS.mysql).tables,
    ).toEqual([]);
    expect(
      extractTablesFromRawSql('SELECT * FROM `orders` WHERE id = 1', LEXICONS.mysql).tables,
    ).toEqual(['orders']);
  });

  it('extracts backtick- and bracket-quoted table names', () => {
    expect(extractTablesFromRawSql('SELECT * FROM `orders` WHERE x = 1').tables).toEqual([
      'orders',
    ]);
    expect(extractTablesFromRawSql('SELECT * FROM [orders] WHERE x = 1').tables).toEqual([
      'orders',
    ]);
  });

  it('extracts schema-qualified quoted names', () => {
    expect(extractTablesFromRawSql('SELECT * FROM "public"."orders" WHERE id = 1').tables).toEqual([
      'public.orders',
    ]);
  });

  it('skips non-simple quoted names without misreading the following keyword', () => {
    expect(extractTablesFromRawSql('SELECT * FROM "my table" WHERE id = 1').tables).toEqual([]);
  });

  it('does not fabricate tables from keyword-named quoted identifiers', () => {
    expect(extractTablesFromRawSql('SELECT "join" x FROM t').tables).toEqual(['t']);
    expect(extractTablesFromRawSql('SELECT "update", "from" FROM t').tables).toEqual(['t']);
  });

  it('excludes quoted CTE aliases', () => {
    expect(
      extractTablesFromRawSql('WITH "agg" AS (SELECT * FROM raw_events) SELECT * FROM "agg"')
        .tables,
    ).toEqual(['raw_events']);
  });

  it('extracts TRUNCATE targets', () => {
    expect(extractTablesFromRawSql('TRUNCATE TABLE users').tables).toEqual(['users']);
    expect(extractTablesFromRawSql('TRUNCATE users').tables).toEqual(['users']);
    expect(extractTablesFromRawSql('TRUNCATE TABLE ONLY archive.users').tables).toEqual([
      'archive.users',
    ]);
  });

  it('does not fabricate TABLE/ONLY when a non-simple quoted name follows the anchor', () => {
    // Regex backtracking out of the optional keyword groups must not turn
    // the keyword itself into the captured table name.
    expect(extractTablesFromRawSql('TRUNCATE TABLE "my table"').tables).toEqual([]);
    expect(extractTablesFromRawSql('TRUNCATE TABLE ONLY "my table"').tables).toEqual([]);
    expect(extractTablesFromRawSql('SELECT * FROM ONLY "my table" WHERE id = 1').tables).toEqual(
      [],
    );
    expect(extractTablesFromRawSql('UPDATE ONLY "my table" SET x = 1').tables).toEqual([]);
  });

  it('still extracts tables literally named table or only-adjacent quoted names', () => {
    expect(extractTablesFromRawSql('TRUNCATE "table"').tables).toEqual(['table']);
    expect(extractTablesFromRawSql('TRUNCATE TABLE "orders"').tables).toEqual(['orders']);
    expect(extractTablesFromRawSql('SELECT * FROM "table" WHERE id = 1').tables).toEqual(['table']);
  });

  it('does not emit a fragment of a bracket identifier containing ]] escapes', () => {
    expect(extractTablesFromRawSql('SELECT * FROM [a]]b] WHERE x = 1').tables).toEqual([]);
  });

  it('a $ inside an identifier does not hide the tables that follow', () => {
    for (const lexicon of [LEXICONS.mysql, LEXICONS.postgresql]) {
      expect(
        extractTablesFromRawSql('SELECT a$b$c FROM orders WHERE x = 1', lexicon).tables,
      ).toEqual(['orders']);
    }
  });

  it('postgres: nested array brackets do not hide the tables that follow', () => {
    expect(
      extractTablesFromRawSql(
        'SELECT ARRAY[ARRAY[1,2]] FROM orders WHERE id = $1',
        LEXICONS.postgresql,
      ).tables,
    ).toEqual(['orders']);
  });
});

describe('extractTablesFromRawSql: only real tables', () => {
  const raw = (text: string) => extractTablesFromRawSql(text, LEXICONS.postgresql).tables;

  it('stays linear when a WITH query contains a long comment', () => {
    // Blanked comments are long whitespace runs; the CTE alias scan used to
    // try every split of them (seconds for this input).
    const text = `WITH x AS (SELECT 1) SELECT a /*${'c'.repeat(60_000)}*/ FROM t`;
    const start = performance.now();
    expect(raw(text)).toEqual(['t']);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('excludes a CTE alias when no space precedes the parenthesis', () => {
    expect(raw('WITH recent AS(SELECT * FROM events) SELECT * FROM recent')).toEqual(['events']);
    expect(raw('WITH r(id)AS NOT MATERIALIZED(SELECT * FROM events) SELECT * FROM r')).toEqual([
      'events',
    ]);
  });

  it.each([
    ['INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2', ['t']],
    ['INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2', ['t']],
    ['MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1', ['t']],
    ['ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES u ON UPDATE CASCADE', []],
    ['SELECT * FROM jobs FOR UPDATE SKIP LOCKED', ['jobs']],
    ['SELECT * FROM jobs FOR NO KEY UPDATE OF jobs', ['jobs']],
    ['WITH a AS (SELECT 1) UPDATE users SET x = 1', ['users']],
  ])('UPDATE names a table only as a statement verb: %s', (text, expected) => {
    expect(raw(text)).toEqual(expected);
  });

  it.each([
    ['SELECT extract(year FROM created_at) FROM orders', ['orders']],
    ['SELECT substring(name FROM 1), trim(both FROM name) FROM orders', ['orders']],
    ['SELECT trim((SELECT name FROM users)) FROM orders', ['orders', 'users']],
    ['SELECT * FROM a WHERE x IS DISTINCT FROM y', ['a']],
  ])('ignores FROM that is not a table clause: %s', (text, expected) => {
    expect(raw(text)).toEqual(expected);
  });

  it.each([
    ['SELECT * FROM generate_series(1, 10)', []],
    ['SELECT * FROM a CROSS JOIN LATERAL (SELECT 1) x', ['a']],
    ['SELECT * FROM a JOIN LATERAL f(a.id) x ON true', ['a']],
    ['INSERT INTO t(a) VALUES (1)', ['t']],
    ['SELECT * FROM orders (NOLOCK)', ['orders']],
  ])('ignores functions and LATERAL: %s', (text, expected) => {
    expect(raw(text)).toEqual(expected);
  });

  it('keeps every part of a multi-part name', () => {
    expect(raw('SELECT * FROM mydb.dbo.orders')).toEqual(['mydb.dbo.orders']);
    expect(raw('SELECT * FROM mydb..orders')).toEqual(['mydb..orders']);
  });

  it('drops a qualified name whose last part is not simple, not just that part', () => {
    expect(raw('SELECT * FROM public."my table"')).toEqual([]);
  });

  it('does not mistake a column alias for a CTE alias', () => {
    expect(raw('WITH a AS (SELECT id AS orders FROM events) SELECT * FROM orders')).toEqual([
      'orders',
      'events',
    ]);
  });

  it.each(['', 'SELECT * FROM', 'SELECT * FROM public.', 'SELECT * FROM t ('])(
    'finds nothing, without throwing, in incomplete SQL: "%s"',
    (text) => {
      expect(raw(text)).toEqual([]);
    },
  );
});

describe('extractTables: CTE names are not tables', () => {
  it('excludes a CTE reference, so the real table is primary', () => {
    const cq = compile((k) =>
      k
        .with('recent', (qb) => qb.selectFrom('events').selectAll())
        .selectFrom('recent')
        .selectAll(),
    );
    expect(extractTables(cq.query).tables).toEqual(['events']);
  });

  it('keeps a physical table that a CTE of the same name reads', () => {
    const cq = compile((k) =>
      k
        .with('orders', (qb) => qb.selectFrom('orders').selectAll())
        .selectFrom('orders')
        .selectAll(),
    );
    expect(extractTables(cq.query).tables).toEqual(['orders']);
  });

  it('excludes the self-reference of a recursive CTE', () => {
    const cq = compile((k) =>
      k
        .withRecursive('tree', (qb) =>
          qb
            .selectFrom('nodes')
            .select('id')
            .unionAll(qb.selectFrom('tree').select('id') as any),
        )
        .selectFrom('tree')
        .selectAll(),
    );
    expect(extractTables(cq.query).tables).toEqual(['nodes']);
  });

  it('excludes earlier CTEs used by later ones, and keeps schema-qualified names', () => {
    const cq = compile((k) =>
      k
        .with('a', (qb) => qb.selectFrom('x').selectAll())
        .with('b', (qb) => qb.selectFrom('a').selectAll())
        .selectFrom('b')
        .innerJoin('archive.a', 'archive.a.id', 'b.id')
        .selectAll(),
    );
    expect(extractTables(cq.query).tables).toEqual(['archive.a', 'x']);
  });

  it('keeps an insert target that shares its name with a CTE', () => {
    const cq = compile((k) =>
      k
        .with('orders', (qb) => qb.selectFrom('staging').selectAll())
        .insertInto('orders')
        .expression((eb) => eb.selectFrom('orders').selectAll()),
    );
    expect(extractTables(cq.query).tables).toEqual(['orders', 'staging']);
  });
});
