import { diag, metrics, trace } from '@opentelemetry/api';
import { describe, expect, it, vi } from 'vitest';
import { normalizeOptions } from '../../src/options.js';

describe('normalizeOptions', () => {
  it('applies safe defaults', () => {
    const opts = normalizeOptions();
    expect(opts).toMatchObject({
      enabled: true,
      queryText: 'sanitized',
      maxQueryTextLength: 4096,
      fingerprint: true,
      summary: true,
      tables: true,
      hash: true,
      metrics: { operationDuration: true, connectionWaitTime: true },
      transactions: true,
      recordExceptions: true,
      recordErrorMessages: true,
    });
    expect(opts.dbSystem).toBeUndefined();
    expect(opts.attributes).toBeUndefined();
    expect(opts.redact).toBeUndefined();
    expect(opts.shouldObserve).toBeUndefined();
    expect(opts.namespace).toBeUndefined();
    expect(opts.serverAddress).toBeUndefined();
    expect(opts.serverPort).toBeUndefined();
    expect(opts.poolName).toBeUndefined();
    expect(opts.tracerProvider).toBeUndefined();
    expect(opts.meterProvider).toBeUndefined();
  });

  it('normalizes metrics booleans and per-metric objects', () => {
    expect(normalizeOptions({ metrics: false }).metrics).toEqual({
      operationDuration: false,
      connectionWaitTime: false,
    });
    expect(normalizeOptions({ metrics: { connectionWaitTime: false } }).metrics).toEqual({
      operationDuration: true,
      connectionWaitTime: false,
    });
    expect(normalizeOptions({ metrics: { operationDuration: false } }).metrics).toEqual({
      operationDuration: false,
      connectionWaitTime: true,
    });
  });

  it('passes through poolName', () => {
    expect(normalizeOptions({ poolName: 'read-replica' }).poolName).toBe('read-replica');
  });

  it('honors overrides', () => {
    const redact = (sql: string) => sql;
    const shouldObserve = () => true;
    const opts = normalizeOptions({
      enabled: false,
      queryText: 'off',
      metrics: false,
      redact,
      shouldObserve,
    });
    expect(opts.enabled).toBe(false);
    expect(opts.queryText).toBe('off');
    expect(opts.metrics).toEqual({ operationDuration: false, connectionWaitTime: false });
    expect(opts.redact).toBe(redact);
    expect(opts.shouldObserve).toBe(shouldObserve);
  });

  it('passes through an injected tracerProvider/meterProvider', () => {
    const tracerProvider = trace.getTracerProvider();
    const meterProvider = metrics.getMeterProvider();
    const opts = normalizeOptions({ tracerProvider, meterProvider });
    expect(opts.tracerProvider).toBe(tracerProvider);
    expect(opts.meterProvider).toBe(meterProvider);
  });
});

describe('queryText validation', () => {
  it('accepts the three valid modes', () => {
    expect(normalizeOptions({ queryText: 'off' }).queryText).toBe('off');
    expect(normalizeOptions({ queryText: 'sanitized' }).queryText).toBe('sanitized');
    expect(normalizeOptions({ queryText: 'parameterized' }).queryText).toBe('parameterized');
  });

  it('treats null like undefined: safe default, no warning (pre-validation ?? semantics)', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    expect(normalizeOptions({ queryText: null as never }).queryText).toBe('sanitized');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('falls back to sanitized for an unrecognized value, warning through diag', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    // A plain-JS caller's typo must degrade to the SAFE mode, never to
    // parameterized (which would emit raw SQL).
    expect(normalizeOptions({ queryText: 'sanitised' as never }).queryText).toBe('sanitized');
    expect(normalizeOptions({ queryText: 'full' as never }).queryText).toBe('sanitized');
    expect(spy.mock.calls.some(([msg]) => String(msg).includes('queryText'))).toBe(true);
    spy.mockRestore();
  });
});

/**
 * Boolean options plumbed from env/JSON config arrive as strings or numbers.
 * Bare truthiness would turn "false" into true, re-enabling the error-capture
 * controls a strict no-value-capture posture depends on.
 */
describe('boolean option validation', () => {
  const warned = (spy: { mock: { calls: unknown[][] } }, option: string) =>
    spy.mock.calls.some(([msg]) => String(msg).includes(option));

  it('falls back to false for a non-boolean error-capture option, warning through diag', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    for (const value of ['false', 'true', 0, 1, {}]) {
      const opts = normalizeOptions({
        recordExceptions: value as never,
        recordErrorMessages: value as never,
      });
      expect(opts.recordExceptions).toBe(false);
      expect(opts.recordErrorMessages).toBe(false);
    }
    expect(warned(spy, 'recordExceptions')).toBe(true);
    expect(warned(spy, 'recordErrorMessages')).toBe(true);
    spy.mockRestore();
  });

  it('falls back to the default for the other non-boolean toggles, warning through diag', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    const options = [
      'enabled',
      'fingerprint',
      'summary',
      'tables',
      'hash',
      'transactions',
    ] as const;
    const opts = normalizeOptions(Object.fromEntries(options.map((o) => [o, 'false'])));
    for (const option of options) {
      expect(opts[option]).toBe(true);
      expect(warned(spy, option)).toBe(true);
    }
    spy.mockRestore();
  });

  it('keeps real booleans, and treats null like undefined without warning', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    expect(normalizeOptions({ recordExceptions: false, hash: false })).toMatchObject({
      recordExceptions: false,
      hash: false,
    });
    expect(normalizeOptions({ recordErrorMessages: null as never }).recordErrorMessages).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('never lets a falsy non-boolean metrics value turn histograms on silently', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    // Metrics carry no query values, so like the other toggles they fall back
    // to the default, but loudly.
    for (const value of [0, '', 'false']) {
      expect(normalizeOptions({ metrics: value as never }).metrics).toEqual({
        operationDuration: true,
        connectionWaitTime: true,
      });
    }
    expect(warned(spy, 'metrics')).toBe(true);
    // Per-metric values are validated the same way.
    expect(normalizeOptions({ metrics: { operationDuration: 'false' as never } }).metrics).toEqual({
      operationDuration: true,
      connectionWaitTime: true,
    });
    expect(warned(spy, 'operationDuration')).toBe(true);
    spy.mockRestore();
  });
});

describe('maxQueryTextLength validation', () => {
  it('accepts valid values, truncating fractions', () => {
    expect(normalizeOptions({ maxQueryTextLength: 0 }).maxQueryTextLength).toBe(0);
    expect(normalizeOptions({ maxQueryTextLength: 100 }).maxQueryTextLength).toBe(100);
    expect(normalizeOptions({ maxQueryTextLength: 1.9 }).maxQueryTextLength).toBe(1);
  });

  it('falls back to the default for negative, NaN, and non-finite values', () => {
    expect(normalizeOptions({ maxQueryTextLength: -1 }).maxQueryTextLength).toBe(4096);
    expect(normalizeOptions({ maxQueryTextLength: Number.NaN }).maxQueryTextLength).toBe(4096);
    expect(normalizeOptions({ maxQueryTextLength: Infinity }).maxQueryTextLength).toBe(4096);
    expect(normalizeOptions({ maxQueryTextLength: -Infinity }).maxQueryTextLength).toBe(4096);
  });
});
