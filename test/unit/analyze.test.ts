import { diag } from '@opentelemetry/api';
import { describe, expect, it, vi } from 'vitest';
import { createAnalyzer, MAX_ANALYZED_SQL_LENGTH } from '../../src/analysis/analyze.js';
import { normalizeOptions } from '../../src/options.js';
import { compile, compileRaw } from '../helpers/compile.js';

const analyze = createAnalyzer(normalizeOptions());

describe('createAnalyzer', () => {
  it('produces a full QueryContext for a builder query', () => {
    const cq = compile((db) => db.selectFrom('orders').selectAll().where('id', '=', 123));
    const ctx = analyze(cq);
    expect(ctx.operation).toBe('SELECT');
    expect(ctx.tables).toEqual(['orders']);
    expect(ctx.primaryTable).toBe('orders');
    expect(ctx.summary).toBe('SELECT orders');
    expect(ctx.fingerprint).toBe('select * from "orders" where "id" = ?');
    expect(ctx.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(ctx.isRaw).toBe(false);
    expect(ctx.sanitizationError).toBe(false);
    expect(ctx.text).toBe(ctx.fingerprint);
    expect(ctx.parameters).toEqual([123]);
  });

  it('flags raw queries and uses best-effort tables', () => {
    const ctx = analyze(compileRaw("SELECT * FROM orders WHERE status = 'paid'"));
    expect(ctx.isRaw).toBe(true);
    expect(ctx.tables).toEqual(['orders']);
    expect(ctx.fingerprint).toBe('SELECT * FROM orders WHERE status = ?');
  });

  it('caches analysis by sql but not parameters', () => {
    const a = analyze(compile((db) => db.selectFrom('t').selectAll().where('id', '=', 1)));
    const b = analyze(compile((db) => db.selectFrom('t').selectAll().where('id', '=', 2)));
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.parameters).toEqual([1]);
    expect(b.parameters).toEqual([2]);
  });

  it('queryText off omits text', () => {
    const analyzeOff = createAnalyzer(normalizeOptions({ queryText: 'off' }));
    const ctx = analyzeOff(compile((db) => db.selectFrom('t').selectAll()));
    expect(ctx.text).toBeUndefined();
  });

  it('queryText parameterized emits compiled sql as-is', () => {
    const analyzeParam = createAnalyzer(normalizeOptions({ queryText: 'parameterized' }));
    const cq = compile((db) => db.selectFrom('t').selectAll().where('id', '=', 1));
    expect(analyzeParam(cq).text).toBe(cq.sql);
  });

  it('redact hook runs last and a throwing hook omits text', () => {
    const analyzeRedact = createAnalyzer(
      normalizeOptions({ redact: (sql) => sql.replace('orders', '[t]') }),
    );
    const ctx = analyzeRedact(compile((db) => db.selectFrom('orders').selectAll()));
    expect(ctx.text).toContain('[t]');
    expect(ctx.fingerprint).toContain('orders'); // fingerprint unaffected by redact

    const analyzeThrow = createAnalyzer(
      normalizeOptions({
        redact: () => {
          throw new Error('boom');
        },
      }),
    );
    expect(analyzeThrow(compile((db) => db.selectFrom('orders').selectAll())).text).toBeUndefined();
  });

  it('a redact hook that fails or returns a non-string omits only the text, with a warning', () => {
    const query = compile((db) => db.selectFrom('orders').selectAll());
    const hooks = [
      () => {
        throw new Error('boom');
      },
      () => undefined as unknown as string,
    ];
    for (const redact of hooks) {
      const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
      const ctx = createAnalyzer(normalizeOptions({ redact }))(query);
      expect(ctx.text).toBeUndefined();
      expect(ctx.fingerprint).toBe('select * from "orders"');
      expect(spy.mock.calls.some(([msg]) => String(msg).includes('redact'))).toBe(true);
      spy.mockRestore();
    }
  });

  it('redact sees the whole text, so truncation cannot split a value it matches', () => {
    // A cap of 25 cuts through "customer_ssn_records"; a hook that only
    // matches the complete quoted name must still remove all of it.
    const redact = (sql: string) => sql.replace(/"customer_ssn_records"/g, '[t]');
    const query = compile((db) => db.selectFrom('customer_ssn_records').selectAll());
    for (const queryText of ['sanitized', 'parameterized'] as const) {
      const analyzeCapped = createAnalyzer(
        normalizeOptions({ queryText, maxQueryTextLength: 25, redact }),
      );
      expect(analyzeCapped(query).text).toBe('select * from [t]');
    }
  });

  it('truncates fingerprint and text to maxQueryTextLength', () => {
    const analyzeShort = createAnalyzer(normalizeOptions({ maxQueryTextLength: 10 }));
    const ctx = analyzeShort(
      compile((db) => db.selectFrom('a_rather_long_table_name').selectAll()),
    );
    expect(ctx.fingerprint.length).toBeLessThanOrEqual(10);
    expect((ctx.text ?? '').length).toBeLessThanOrEqual(10);
  });

  it('hashes the full fingerprint, not the truncated one (no prefix collisions)', () => {
    const analyzeShort = createAnalyzer(normalizeOptions({ maxQueryTextLength: 12 }));
    const a = analyzeShort(compile((db) => db.selectFrom('orders_alpha').selectAll()));
    const b = analyzeShort(compile((db) => db.selectFrom('orders_beta').selectAll()));
    expect(a.fingerprint).toBe(b.fingerprint); // both truncated to the same 12-char prefix
    expect(a.hash).not.toBe(b.hash); // but hashes differ (computed pre-truncation)
  });

  it('freezes the cached tables array to protect the LRU', () => {
    const ctx = analyze(compile((db) => db.selectFrom('orders').selectAll()));
    expect(Object.isFrozen(ctx.tables)).toBe(true);
  });

  it('does not confuse a raw query with a builder query that compiles to identical sql', () => {
    const freshAnalyze = createAnalyzer(normalizeOptions());
    const builder = compile((db) => db.selectFrom('orders').selectAll());
    const raw = compileRaw(builder.sql);
    expect(raw.sql).toBe(builder.sql); // precondition: identical SQL text
    expect(freshAnalyze(raw).isRaw).toBe(true); // raw analyzed first, seeds the cache
    expect(freshAnalyze(builder).isRaw).toBe(false); // must NOT be served the raw entry
  });

  it('does not cache very large sql (memory bound) but still analyzes it', () => {
    const freshAnalyze = createAnalyzer(normalizeOptions());
    const bigSql = `SELECT * FROM orders WHERE note = '${'x'.repeat(40_000)}'`;
    const a = freshAnalyze(compileRaw(bigSql));
    const b = freshAnalyze(compileRaw(bigSql));
    expect(a.operation).toBe('SELECT');
    expect(a.tables).toEqual(['orders']);
    expect(a.tables).not.toBe(b.tables); // distinct analyses — not served from cache

    const small = freshAnalyze(compile((db) => db.selectFrom('orders').selectAll()));
    const smallAgain = freshAnalyze(compile((db) => db.selectFrom('orders').selectAll()));
    expect(small.tables).toBe(smallAgain.tables); // small SQL still uses the cache
  });
});

/**
 * Over the cap, the SQL scanner, fingerprint regexes and hash are skipped:
 * their cost (several passes and allocations per character) would be paid
 * synchronously on the query path, on every execution, since SQL this large
 * is never cached. Only fields that stay cheap and correct are derived.
 */
describe('oversized SQL', () => {
  const pad = (prefix: string) => `${prefix}'${'x'.repeat(MAX_ANALYZED_SQL_LENGTH)}'`;

  it('caps analysis at 128 KiB', () => {
    expect(MAX_ANALYZED_SQL_LENGTH).toBe(128 * 1024);
  });

  it('keeps AST-derived fields for a builder query but skips text, fingerprint and hash', () => {
    const ids = Array.from({ length: 20_000 }, (_, i) => i);
    const cq = compile((db) => db.selectFrom('orders').selectAll().where('id', 'in', ids));
    expect(cq.sql.length).toBeGreaterThan(MAX_ANALYZED_SQL_LENGTH);
    const ctx = createAnalyzer(normalizeOptions())(cq);
    expect(ctx).toMatchObject({
      operation: 'SELECT',
      tables: ['orders'],
      primaryTable: 'orders',
      summary: 'SELECT orders',
      fingerprint: '',
      hash: '',
      isRaw: false,
      sanitizationError: true,
    });
    expect(ctx.text).toBeUndefined();
    expect(ctx.parameters).toHaveLength(20_000);
  });

  it('names a raw query by its first keyword but extracts no tables from it', () => {
    const ctx = createAnalyzer(normalizeOptions())(
      compileRaw(pad('WITH c AS (SELECT 1) DELETE FROM orders WHERE note = ')),
    );
    expect(ctx).toMatchObject({
      operation: 'DELETE',
      tables: [],
      summary: 'DELETE unknown',
      fingerprint: '',
      hash: '',
      isRaw: true,
      sanitizationError: true,
    });
    expect(ctx.text).toBeUndefined();
  });

  it('still emits compiled SQL in parameterized mode, truncated as usual', () => {
    const ctx = createAnalyzer(normalizeOptions({ queryText: 'parameterized' }))(
      compileRaw(pad('SELECT * FROM t WHERE note = ')),
    );
    expect(ctx.text).toBe(pad('SELECT * FROM t WHERE note = ').slice(0, 4096));
  });

  it('analyzes SQL exactly at the cap normally', () => {
    const prefix = 'SELECT * FROM orders WHERE note = ';
    const atCap = `${prefix}'${'x'.repeat(MAX_ANALYZED_SQL_LENGTH - prefix.length - 2)}'`;
    expect(atCap).toHaveLength(MAX_ANALYZED_SQL_LENGTH);
    const ctx = createAnalyzer(normalizeOptions())(compileRaw(atCap));
    expect(ctx.sanitizationError).toBe(false);
    expect(ctx.fingerprint).toBe('SELECT * FROM orders WHERE note = ?');
    expect(ctx.tables).toEqual(['orders']);
  });
});
