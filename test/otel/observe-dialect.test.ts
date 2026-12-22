import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { Kysely, sql, type CompiledQuery } from 'kysely';
import { diag } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeDialect, ObservedDialect } from '../../src/index.js';
import { createFakeDialect } from '../helpers/fake-dialect.js';
import { setupOtel } from '../helpers/otel.js';

let otel: ReturnType<typeof setupOtel>;

beforeEach(() => {
  otel = setupOtel();
});

afterEach(async () => {
  await otel.teardown();
});

function makeDb(script?: (cq: CompiledQuery) => { rows: any[] }, options = {}) {
  const { dialect, driver } = createFakeDialect(script);
  const db = new Kysely<any>({ dialect: observeDialect(dialect, options) });
  return { db, driver };
}

describe('observeDialect end-to-end', () => {
  it('emits a span for a query executed through Kysely', async () => {
    const { db } = makeDb(() => ({ rows: [{ id: 1, secret: 'hunter2' }] }));
    await db
      .selectFrom('orders')
      .selectAll()
      .where('customer_email', '=', 'bob@example.com')
      .execute();

    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe('SELECT orders');
    expect(spans[0]!.attributes['db.system.name']).toBe('postgresql'); // auto-detected
  });

  it('NO-PII: parameter values and row data never appear in any attribute', async () => {
    const { db } = makeDb(() => ({ rows: [{ secret: 'hunter2' }] }));
    await db
      .selectFrom('users')
      .selectAll()
      .where('email', '=', 'bob@example.com')
      .where('ssn', '=', '123-45-6789')
      .execute();

    for (const span of otel.spanExporter.getFinishedSpans()) {
      const all = JSON.stringify(span.attributes) + JSON.stringify(span.events);
      expect(all).not.toContain('bob@example.com');
      expect(all).not.toContain('123-45-6789');
      expect(all).not.toContain('hunter2');
    }
  });

  it('NO-PII: table-shaped bound values never reach span names, attributes, metrics, or the cache', async () => {
    const { db } = makeDb();
    const marker = 'private@example.com';
    const payload = { kind: 'TableNode', table: { identifier: { name: marker } } };
    await db.insertInto('events').values({ payload }).execute();
    // Same SQL, harmless payload: a cache hit must not replay the first payload.
    await db
      .insertInto('events')
      .values({ payload: { ok: true } })
      .execute();

    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.name).toBe('INSERT events');
      expect(JSON.stringify(span.attributes) + JSON.stringify(span.events)).not.toContain(marker);
    }
    const metric = await otel.findMetric('db.client.operation.duration');
    expect(JSON.stringify(metric!.dataPoints.map((p) => p.attributes))).not.toContain(marker);
  });

  it('NO-PII: postgres sql.lit backslash literals never expose the next literal', async () => {
    // Kysely's Postgres compiler does not escape backslashes, so sql.lit('C:\\')
    // emits 'C:\' — a complete literal under Postgres rules.
    const { db } = makeDb();
    const marker = 'private@example.com';
    await sql`select * from files where path = ${sql.lit('C:\\')} and owner = ${sql.lit(marker)}`.execute(
      db,
    );

    const [span] = otel.spanExporter.getFinishedSpans();
    // The full fingerprint proves the detected dialect reached the analyzer:
    // the fail-closed unknown lexicon would stop at "path =".
    expect(span!.attributes['db.query.text']).toBe(
      'select * from files where path = ? and owner = ?',
    );
    expect(JSON.stringify(span!.attributes) + span!.name).not.toContain(marker);
  });

  it('transaction produces nested spans through the Kysely transaction API', async () => {
    const { db } = makeDb();
    await db.transaction().execute(async (trx) => {
      await trx.selectFrom('orders').selectAll().execute();
    });
    const spans = otel.spanExporter.getFinishedSpans();
    const tx = spans.find((s) => s.name === 'TRANSACTION')!;
    const query = spans.find((s) => s.name === 'SELECT orders')!;
    expect(tx.attributes['kysely.transaction.outcome']).toBe('committed');
    expect(query.parentSpanContext?.spanId).toBe(tx.spanContext().spanId);
  });

  it('records the duration metric end-to-end', async () => {
    const { db } = makeDb();
    await db.selectFrom('orders').selectAll().execute();
    const metric = await otel.findMetric('db.client.operation.duration');
    expect(metric).toBeDefined();
  });

  it('records the connection wait_time metric end-to-end', async () => {
    const { db } = makeDb(undefined, { namespace: 'shop' });
    await db.selectFrom('orders').selectAll().execute();
    const metric = await otel.findMetric('db.client.connection.wait_time');
    expect(metric).toBeDefined();
    expect((metric!.dataPoints[0] as any).attributes['db.client.connection.pool.name']).toBe(
      'shop',
    );
  });

  it('gates each histogram independently via the metrics object form', async () => {
    const { db } = makeDb(undefined, { metrics: { connectionWaitTime: false } });
    await db.selectFrom('orders').selectAll().execute();
    const metricData = await otel.collectMetrics();
    const names = metricData
      .flatMap((rm) => rm.scopeMetrics)
      .flatMap((sm) => sm.metrics)
      .map((m) => m.descriptor.name);
    expect(names).toContain('db.client.operation.duration');
    expect(names).not.toContain('db.client.connection.wait_time');
  });

  it('uses the poolName option as db.client.connection.pool.name', async () => {
    const { db } = makeDb(undefined, { poolName: 'read-replica', serverAddress: 'db.internal' });
    await db.selectFrom('orders').selectAll().execute();
    const metric = await otel.findMetric('db.client.connection.wait_time');
    expect((metric!.dataPoints[0] as any).attributes['db.client.connection.pool.name']).toBe(
      'read-replica',
    );
  });

  it('enabled: false returns the dialect untouched (zero overhead, zero spans)', async () => {
    const { dialect } = createFakeDialect();
    const observed = observeDialect(dialect, { enabled: false });
    expect(observed).toBe(dialect);
  });

  it('a non-boolean enabled is ignored with a warning, even when falsy', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    const { dialect } = createFakeDialect();
    expect(observeDialect(dialect, { enabled: 0 as unknown as boolean })).not.toBe(dialect);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('metrics: false emits spans but no metric', async () => {
    const { db } = makeDb(undefined, { metrics: false });
    await db.selectFrom('orders').selectAll().execute();
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(1);
    const metric = await otel.findMetric('db.client.operation.duration');
    expect(metric).toBeUndefined();
  });

  it('dbSystem option overrides auto-detection', async () => {
    const { db } = makeDb(undefined, { dbSystem: 'cockroachdb' });
    await db.selectFrom('orders').selectAll().execute();
    expect(otel.spanExporter.getFinishedSpans()[0]!.attributes['db.system.name']).toBe(
      'cockroachdb',
    );
  });

  it('query errors propagate unchanged to the caller', async () => {
    const boom = new Error('connection reset');
    const { db } = makeDb(() => {
      throw boom;
    });
    await expect(db.selectFrom('orders').selectAll().execute()).rejects.toBe(boom);
  });

  it('returns an already-observed dialect unchanged (no double instrumentation)', () => {
    const { dialect } = createFakeDialect();
    const once = observeDialect(dialect);
    expect(observeDialect(once)).toBe(once);
  });

  it('warns when re-wrapping discards options, stays silent when there are none', () => {
    const spy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    const { dialect } = createFakeDialect();
    const once = observeDialect(dialect);

    expect(observeDialect(once)).toBe(once);
    expect(observeDialect(once, {})).toBe(once);
    expect(spy).not.toHaveBeenCalled(); // idempotent re-wrap without options is fine

    expect(observeDialect(once, { namespace: 'shop' })).toBe(once);
    expect(spy.mock.calls.some(([msg]) => String(msg).includes('already-observed'))).toBe(true);
    spy.mockRestore();
  });

  it('ObservedDialect is directly constructible with public options', async () => {
    const { dialect } = createFakeDialect();
    const db = new Kysely<any>({
      dialect: new ObservedDialect(dialect, { dbSystem: 'cockroachdb' }),
    });
    await db.selectFrom('orders').selectAll().execute();
    expect(otel.spanExporter.getFinishedSpans()[0]!.attributes['db.system.name']).toBe(
      'cockroachdb',
    );
  });

  it('routes spans and metrics through injected providers instead of the globals', async () => {
    const spanExporter = new InMemorySpanExporter();
    const tracerProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(spanExporter)],
    });
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const meterProvider = new MeterProvider({
      readers: [
        new PeriodicExportingMetricReader({
          exporter: metricExporter,
          exportIntervalMillis: 3_600_000,
        }),
      ],
    });

    const { db } = makeDb(undefined, { tracerProvider, meterProvider });
    await db.selectFrom('orders').selectAll().execute();

    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0); // global registry untouched
    expect(spanExporter.getFinishedSpans()).toHaveLength(1);
    await meterProvider.forceFlush();
    const metric = metricExporter
      .getMetrics()
      .flatMap((rm) => rm.scopeMetrics)
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === 'db.client.operation.duration');
    expect(metric).toBeDefined();
    await tracerProvider.shutdown();
    await meterProvider.shutdown();
  });

  it('does not re-wrap a dialect observed by another copy of the package', () => {
    const { dialect } = createFakeDialect();
    // Simulates an ObservedDialect from a second physical copy (pnpm link,
    // dual ESM/CJS load): not instanceof our class, but carrying the marker.
    const foreignWrapper = {
      ...dialect,
      [Symbol.for('kysely-opentelemetry.observed')]: true,
    };
    expect(observeDialect(foreignWrapper)).toBe(foreignWrapper);
  });

  it('re-wraps an object whose marker is present but not `true` (defensive validation)', () => {
    const { dialect } = createFakeDialect();
    const bogus = {
      ...dialect,
      [Symbol.for('kysely-opentelemetry.observed')]: 'yes',
    };
    expect(observeDialect(bogus)).not.toBe(bogus);
  });
});
