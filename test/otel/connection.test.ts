import { diag, metrics, SpanKind, SpanStatusCode, trace, type Context } from '@opentelemetry/api';
import { CompiledQuery } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAnalyzer } from '../../src/analysis/analyze.js';
import type { QueryContext } from '../../src/analysis/analyze.js';
import { ObservedConnection } from '../../src/observed-connection.js';
import { normalizeOptions } from '../../src/options.js';
import { createDurationHistogram } from '../../src/otel/metrics.js';
import { compile } from '../helpers/compile.js';
import { FakeConnection } from '../helpers/fake-dialect.js';
import { setupOtel } from '../helpers/otel.js';

let otel: ReturnType<typeof setupOtel>;

beforeEach(() => {
  otel = setupOtel();
});

afterEach(async () => {
  await otel.teardown();
});

function makeConnection(script = (_cq: CompiledQuery) => ({ rows: [{ id: 1 }] })) {
  const options = normalizeOptions();
  const inner = new FakeConnection(script as any);
  const connection = new ObservedConnection(inner, {
    options,
    analyze: createAnalyzer(options),
    tracer: trace.getTracer('test'),
    histogram: createDurationHistogram(metrics.getMeter('test')),
    dbSystem: 'postgresql',
  });
  return { connection, inner };
}

const SELECT = compile((db) => db.selectFrom('orders').selectAll().where('id', '=', 7));

describe('ObservedConnection.executeQuery', () => {
  it('creates a CLIENT span named from the summary with full attributes', async () => {
    const { connection } = makeConnection();
    // A non-hex sentinel value so the no-leak check below can't collide with
    // the hex query hash (which legitimately contains any hex digit).
    const query = compile((db) =>
      db.selectFrom('orders').selectAll().where('status', '=', 'zzPARAMzz'),
    );
    const result = await connection.executeQuery(query);
    expect(result.rows).toEqual([{ id: 1 }]);

    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe('SELECT orders');
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.attributes['db.system.name']).toBe('postgresql');
    expect(span.attributes['db.operation.name']).toBe('SELECT');
    expect(span.attributes['db.query.hash']).toMatch(/^[0-9a-f]{16}$/);
    expect(span.attributes['db.response.returned_rows']).toBe(1);
    expect(span.attributes['kysely.query.parameter_count']).toBe(1);
    expect(JSON.stringify(span.attributes)).not.toContain('zzPARAMzz'); // no parameter values
  });

  it('records the duration histogram', async () => {
    const { connection } = makeConnection();
    await connection.executeQuery(SELECT);
    const metric = await otel.findMetric('db.client.operation.duration');
    expect(metric).toBeDefined();
    const point = (metric!.dataPoints[0] ?? {}) as any;
    expect(point.attributes['db.query.summary']).toBe('SELECT orders');
    expect(point.value.count).toBe(1);
  });

  it('records the duration in the query span context, for exemplars', async () => {
    const contexts: unknown[] = [];
    const options = normalizeOptions();
    const connection = new ObservedConnection(new FakeConnection(() => ({ rows: [] })), {
      options,
      analyze: createAnalyzer(options),
      tracer: trace.getTracer('test'),
      histogram: { record: (_value, _attributes, ctx) => contexts.push(ctx) },
      dbSystem: 'postgresql',
    });
    await connection.executeQuery(SELECT);
    const [span] = otel.spanExporter.getFinishedSpans();
    expect(contexts).toHaveLength(1);
    expect(trace.getSpanContext(contexts[0] as Context)?.spanId).toBe(span!.spanContext().spanId);
  });

  it('records errors, sets status, rethrows unchanged, and still ends the span', async () => {
    const boom = Object.assign(new Error('dup key'), { code: '23505' });
    const { connection } = makeConnection(() => {
      throw boom;
    });
    await expect(connection.executeQuery(SELECT)).rejects.toBe(boom);

    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0]!.attributes['error.type']).toBe('23505');
  });

  it('executes un-instrumented when analysis fails (safety invariant)', async () => {
    const options = normalizeOptions();
    const inner = new FakeConnection(() => ({ rows: [] }));
    const connection = new ObservedConnection(inner, {
      options,
      analyze: () => {
        throw new Error('analyzer exploded');
      },
      tracer: trace.getTracer('test'),
      dbSystem: 'postgresql',
    });
    const result = await connection.executeQuery(SELECT);
    expect(result.rows).toEqual([]);
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0);
  });

  it('NO-PII: comment content never reaches span attributes in sanitized mode', async () => {
    const { connection } = makeConnection();
    const raw = CompiledQuery.raw(
      'SELECT * FROM orders -- customer_email=alice@example.com trace=zzTRACEzz',
      [],
    );
    await connection.executeQuery(raw);

    const span = otel.spanExporter.getFinishedSpans()[0]!;
    const all = JSON.stringify(span.attributes);
    expect(all).not.toContain('alice@example.com');
    expect(all).not.toContain('zzTRACEzz');
    expect(span.attributes['db.query.text']).toBe('SELECT * FROM orders');
  });
});

describe('ObservedConnection.streamQuery', () => {
  it('ends the span when iteration completes and counts streamed rows', async () => {
    const { connection } = makeConnection(() => ({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }] }));
    const rows: unknown[] = [];
    for await (const chunk of connection.streamQuery(SELECT, 1)) {
      rows.push(...chunk.rows);
      expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0); // still open mid-stream
    }
    expect(rows).toHaveLength(3);
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes['db.response.returned_rows']).toBe(3);
    // Backstop-only marker: a normally-completed stream is never tagged.
    expect(spans[0]!.attributes['kysely.stream.outcome']).toBeUndefined();
  });

  it('ends the span with error status when the stream throws', async () => {
    const boom = new Error('stream broke');
    const { connection } = makeConnection(() => {
      throw boom;
    });
    await expect(async () => {
      // The loop variable only drives the iteration.
      // oxlint-disable-next-line eslint/no-unused-vars
      for await (const _ of connection.streamQuery(SELECT, 1)) {
        // never reached
      }
    }).rejects.toBe(boom);
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
  });

  it('ends the span when the consumer breaks early', async () => {
    const { connection } = makeConnection(() => ({ rows: [{ id: 1 }, { id: 2 }] }));
    // The loop variable only drives the iteration.
    // oxlint-disable-next-line eslint/no-unused-vars
    for await (const _ of connection.streamQuery(SELECT, 1)) {
      break; // triggers iterator.return()
    }
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(1);
  });

  /** An inner stream whose cleanup (like pg's cursor.close() in a finally)
   *  takes time and reports what it observed. */
  function withSlowCleanup(inner: FakeConnection, cleanup: () => void = () => {}) {
    const seen = { finishedSpans: -1, activeSpanId: undefined as string | undefined };
    (inner as any).streamQuery = async function* () {
      try {
        yield { rows: [{ id: 1 }] };
        yield { rows: [{ id: 2 }] };
      } finally {
        await new Promise((r) => setTimeout(r, 25));
        seen.finishedSpans = otel.spanExporter.getFinishedSpans().length;
        seen.activeSpanId = trace.getActiveSpan()?.spanContext().spanId;
        cleanup();
      }
    };
    return seen;
  }

  it('early break: ends the span after inner cleanup, which runs in the query context (R5)', async () => {
    const { connection, inner } = makeConnection();
    const seen = withSlowCleanup(inner);
    // The loop variable only drives the iteration.
    // oxlint-disable-next-line eslint/no-unused-vars
    for await (const _ of connection.streamQuery(SELECT, 1)) {
      break;
    }
    const [span] = otel.spanExporter.getFinishedSpans();
    expect(seen.finishedSpans).toBe(0); // span still open while the cursor closes
    expect(seen.activeSpanId).toBe(span!.spanContext().spanId);
    const [secs, nanos] = span!.duration;
    expect(secs * 1000 + nanos / 1e6).toBeGreaterThanOrEqual(20); // includes cleanup
    expect(span!.status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it('early break: a failing cleanup rejects with its own error and marks the span (R5)', async () => {
    const closeError = new Error('cursor close failed');
    const { connection, inner } = makeConnection();
    withSlowCleanup(inner, () => {
      throw closeError;
    });
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next();
    await expect(iterator.return!()).rejects.toBe(closeError);
    const [span] = otel.spanExporter.getFinishedSpans();
    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
    expect(span!.status.message).toBe('cursor close failed');
  });

  it('throw(): ends the span after inner cleanup, with the injected error (R5)', async () => {
    const reason = new Error('consumer aborted');
    const { connection, inner } = makeConnection();
    const seen = withSlowCleanup(inner);
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next();
    await expect(iterator.throw!(reason)).rejects.toBe(reason);
    const [span] = otel.spanExporter.getFinishedSpans();
    expect(seen.finishedSpans).toBe(0);
    expect(seen.activeSpanId).toBe(span!.spanContext().spanId);
    expect(span!.status.message).toBe('consumer aborted');
  });

  it('throw() without an argument raises a real Error, not undefined', async () => {
    const { connection } = makeConnection(() => ({ rows: [{ id: 1 }, { id: 2 }] }));
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next();
    await expect(iterator.throw!()).rejects.toBeInstanceOf(Error);
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
  });

  it('throw() on an inner iterator without a throw method rejects and ends the span', async () => {
    const reason = new Error('consumer aborted');
    const { connection, inner } = makeConnection();
    const rows = [{ rows: [{ id: 1 }] }, { rows: [{ id: 2 }] }];
    // A hand-written iterator: next() only, no return() or throw().
    (inner as any).streamQuery = () => ({
      [Symbol.asyncIterator]() {
        return this;
      },
      async next() {
        const value = rows.shift();
        return value ? { done: false, value } : { done: true, value: undefined };
      },
    });
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next();
    await expect(iterator.throw!(reason)).rejects.toBe(reason);
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0]!.status.message).toBe('consumer aborted');
  });

  it('throw() that the inner iterator recovers from keeps the span open until the stream ends', async () => {
    const { connection, inner } = makeConnection();
    // A generator that catches the injected error and keeps streaming.
    (inner as any).streamQuery = async function* () {
      try {
        yield { rows: [{ id: 1 }] };
      } catch {
        yield { rows: [{ id: 2 }, { id: 3 }] };
      }
      yield { rows: [{ id: 4 }] };
    };
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next();
    const recovered = await iterator.throw!(new Error('retry'));
    expect(recovered).toEqual({ done: false, value: { rows: [{ id: 2 }, { id: 3 }] } });
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0); // still streaming

    expect((await iterator.next()).done).toBe(false);
    expect((await iterator.next()).done).toBe(true);
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(spans[0]!.attributes['db.response.returned_rows']).toBe(4);
  });

  it('throw() that the inner iterator catches and then finishes ends the span with the error', async () => {
    const reason = new Error('consumer aborted');
    const { connection, inner } = makeConnection();
    // Catches the injected error, then returns: throw() resolves with done.
    (inner as any).streamQuery = async function* () {
      try {
        yield { rows: [{ id: 1 }] };
      } catch {
        return;
      }
    };
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next();
    expect(await iterator.throw!(reason)).toEqual({ done: true, value: undefined });
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0]!.status.message).toBe('consumer aborted');
  });

  it('throw() recovery yielding a chunk without a rows array leaves the row count alone', async () => {
    const { connection, inner } = makeConnection();
    (inner as any).streamQuery = async function* () {
      try {
        yield { rows: [{ id: 1 }] };
      } catch {
        yield {}; // not a QueryResult with rows: counted as zero
      }
    };
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next();
    expect((await iterator.throw!(new Error('retry'))).done).toBe(false);
    expect((await iterator.next()).done).toBe(true);
    const [span] = otel.spanExporter.getFinishedSpans();
    expect(span!.attributes['db.response.returned_rows']).toBe(1);
  });

  it('does not record a duration metric when a stream is force-closed on release', async () => {
    const { connection } = makeConnection(() => ({ rows: [{ id: 1 }, { id: 2 }] }));
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next(); // start, then abandon without finishing
    connection.endOpenStreamSpans();
    const span = otel.spanExporter.getFinishedSpans()[0]!;
    expect(span.attributes['kysely.stream.outcome']).toBe('released_unfinished');
    const metric = await otel.findMetric('db.client.operation.duration');
    expect(metric?.dataPoints ?? []).toHaveLength(0);
  });

  it('ends the span with error status when the inner streamQuery throws synchronously', async () => {
    const boom = new Error('streaming not supported');
    const { connection, inner } = makeConnection();
    (inner as any).streamQuery = () => {
      throw boom;
    };

    expect(() => connection.streamQuery(SELECT, 1)).toThrow(boom);

    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0]!.attributes['error.type']).toBe('Error');

    const metric = await otel.findMetric('db.client.operation.duration');
    expect((metric!.dataPoints[0] as any).attributes['error.type']).toBe('Error');
  });
});

describe('shouldObserve filter', () => {
  function makeFiltered(shouldObserve: (ctx: QueryContext) => boolean) {
    const options = normalizeOptions({ shouldObserve });
    const inner = new FakeConnection((() => ({ rows: [] })) as any);
    return new ObservedConnection(inner, {
      options,
      analyze: createAnalyzer(options),
      tracer: trace.getTracer('test'),
      histogram: createDurationHistogram(metrics.getMeter('test')),
      dbSystem: 'postgresql',
    });
  }

  it('skips span and metric when the filter returns false', async () => {
    const connection = makeFiltered((ctx) => ctx.summary !== 'SELECT orders');
    const result = await connection.executeQuery(SELECT);
    expect(result.rows).toEqual([]); // query still executes
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0);
    const metric = await otel.findMetric('db.client.operation.duration');
    expect(metric?.dataPoints ?? []).toHaveLength(0);
  });

  it('observes when the filter returns true, and fails open when it throws', async () => {
    const observing = makeFiltered(() => true);
    await observing.executeQuery(SELECT);
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(1);

    const throwing = makeFiltered(() => {
      throw new Error('broken filter');
    });
    await throwing.executeQuery(SELECT);
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(2); // still observed
  });

  it('observes when the filter returns nothing: only false skips', async () => {
    const connection = makeFiltered((() => undefined) as unknown as () => boolean);
    await connection.executeQuery(SELECT);
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(1);
  });

  it('passes a filtered-out stream through unobserved', async () => {
    const options = normalizeOptions({ shouldObserve: () => false });
    const inner = new FakeConnection((() => ({ rows: [{ id: 1 }, { id: 2 }] })) as any);
    const connection = new ObservedConnection(inner, {
      options,
      analyze: createAnalyzer(options),
      tracer: trace.getTracer('test'),
      dbSystem: 'postgresql',
    });
    const rows: unknown[] = [];
    for await (const chunk of connection.streamQuery(SELECT, 1)) rows.push(...chunk.rows);
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0);
  });

  it('warns through diag when the filter throws (fail-open must not be silent)', async () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    const throwing = makeFiltered(() => {
      throw new Error('broken filter');
    });
    await throwing.executeQuery(SELECT);
    expect(spy.mock.calls.some(([msg]) => String(msg).includes('shouldObserve'))).toBe(true);
    spy.mockRestore();
  });
});

describe('ObservedConnection session members (Kysely 0.29+)', () => {
  // Kysely calls these on the connection the driver handed out (the wrapper)
  // to abort in-flight queries; they must reach the inner connection.
  type ControlProvider = Parameters<NonNullable<ObservedConnection['cancelQuery']>>[0];

  it('forwards cancelQuery, killSession and collectSessionInfo to the inner connection', async () => {
    const calls: string[] = [];
    const provider = (async () => {}) as ControlProvider;
    const inner = new FakeConnection((() => ({ rows: [] })) as any) as FakeConnection & {
      cancelQuery: (p: ControlProvider) => Promise<void>;
      killSession: (p: ControlProvider) => Promise<void>;
      collectSessionInfo: () => Promise<void>;
    };
    inner.cancelQuery = async (p) => void calls.push(`cancel:${p === provider}`);
    inner.killSession = async (p) => void calls.push(`kill:${p === provider}`);
    inner.collectSessionInfo = async () => void calls.push('collect');

    const options = normalizeOptions();
    const connection = new ObservedConnection(inner, {
      options,
      analyze: createAnalyzer(options),
      tracer: trace.getTracer('test'),
      dbSystem: 'postgresql',
    });
    await connection.collectSessionInfo!();
    await connection.cancelQuery!(provider);
    await connection.killSession!(provider);
    expect(calls).toEqual(['collect', 'cancel:true', 'kill:true']);
  });

  it('leaves them undefined when the inner connection lacks them', () => {
    const { connection } = makeConnection(); // FakeConnection defines none
    expect(connection.cancelQuery).toBeUndefined();
    expect(connection.killSession).toBeUndefined();
    expect(connection.collectSessionInfo).toBeUndefined();
  });
});

describe('acquire-duration span attribute', () => {
  it('emits acquire duration on the first query span only', async () => {
    const { connection } = makeConnection();
    connection.acquireDurationMs = 12.5;
    await connection.executeQuery(SELECT);
    await connection.executeQuery(SELECT);
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans[0]!.attributes['kysely.pool.acquire_duration_ms']).toBe(12.5);
    expect(spans[1]!.attributes['kysely.pool.acquire_duration_ms']).toBeUndefined();
  });

  it('does not leak the acquire duration onto a later query when the first is filtered', async () => {
    const options = normalizeOptions({ shouldObserve: (ctx) => ctx.operation !== 'SELECT' });
    const inner = new FakeConnection((() => ({ rows: [] })) as any);
    const connection = new ObservedConnection(inner, {
      options,
      analyze: createAnalyzer(options),
      tracer: trace.getTracer('test'),
      dbSystem: 'postgresql',
    });
    connection.acquireDurationMs = 42;
    await connection.executeQuery(SELECT); // filtered: unobserved, consumes the duration
    const INSERT = compile((db) => db.insertInto('orders').values({ id: 1 }));
    await connection.executeQuery(INSERT); // observed, must NOT inherit 42
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe('INSERT orders');
    expect(spans[0]!.attributes['kysely.pool.acquire_duration_ms']).toBeUndefined();
  });
});
