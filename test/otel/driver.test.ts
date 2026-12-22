import {
  context,
  createContextKey,
  metrics,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import type { DatabaseConnection } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAnalyzer } from '../../src/analysis/analyze.js';
import { ObservedConnection } from '../../src/observed-connection.js';
import { ObservedDriver } from '../../src/observed-driver.js';
import { normalizeOptions, type KyselyOtelOptions } from '../../src/options.js';
import {
  createDurationHistogram,
  createWaitTimeHistogram,
  resolveWaitTimeAttributes,
} from '../../src/otel/metrics.js';
import { compile } from '../helpers/compile.js';
import { createFakeDialect, FakeDriver } from '../helpers/fake-dialect.js';
import { setupOtel } from '../helpers/otel.js';

let otel: ReturnType<typeof setupOtel>;

beforeEach(() => {
  otel = setupOtel();
});

afterEach(async () => {
  await otel.teardown();
});

function makeDriver(
  overrides: KyselyOtelOptions = {},
  script: () => { rows: any[] } = () => ({ rows: [] }),
) {
  const options = normalizeOptions(overrides);
  const { driver: fakeDriver } = createFakeDialect(script);
  const meter = metrics.getMeter('test');
  const driver = new ObservedDriver(fakeDriver, {
    options,
    analyze: createAnalyzer(options),
    tracer: trace.getTracer('test'),
    ...(options.metrics.operationDuration && { histogram: createDurationHistogram(meter) }),
    ...(options.metrics.connectionWaitTime && {
      waitTimeHistogram: createWaitTimeHistogram(meter),
      waitTimeAttributes: resolveWaitTimeAttributes(options, 'postgresql'),
    }),
    dbSystem: 'postgresql',
  });
  return { driver, fakeDriver };
}

const SELECT = compile((db) => db.selectFrom('orders').selectAll());

describe('ObservedDriver connection wrapping', () => {
  it('wraps acquired connections, reusing one wrapper per inner connection', async () => {
    const { driver } = makeDriver();
    const first = await driver.acquireConnection();
    await driver.releaseConnection(first);
    const second = await driver.acquireConnection();
    expect(first).toBeInstanceOf(ObservedConnection);
    expect(second).toBe(first);
  });

  it('records acquire duration on the wrapper for the first query span', async () => {
    const { driver, fakeDriver } = makeDriver();
    fakeDriver.acquireDelayMs = 15;
    const connection = (await driver.acquireConnection()) as ObservedConnection;
    expect(connection.acquireDurationMs).toBeGreaterThanOrEqual(10);
  });

  it('records the connection wait_time metric on acquire with a pool name', async () => {
    const { driver } = makeDriver({ serverAddress: 'db.internal', serverPort: 5432 });
    await driver.acquireConnection();
    const metric = await otel.findMetric('db.client.connection.wait_time');
    expect(metric).toBeDefined();
    const point = metric!.dataPoints[0] as any;
    expect(point.value.count).toBe(1);
    expect(point.attributes['db.client.connection.pool.name']).toBe('db.internal:5432');
    expect(point.attributes['error.type']).toBeUndefined();
  });

  it('records wait_time with error.type when acquisition fails, rethrowing the error unchanged', async () => {
    // Pool exhaustion is what the metric exists to show; a failed (often the
    // longest) wait must not vanish from the distribution.
    const { driver, fakeDriver } = makeDriver({ serverAddress: 'db.internal' });
    const timeout = Object.assign(new Error('Knex: Timeout acquiring a connection'), {
      code: 'ETIMEDOUT',
    });
    fakeDriver.acquireDelayMs = 15;
    fakeDriver.acquireError = timeout;
    await expect(driver.acquireConnection()).rejects.toBe(timeout);
    const metric = await otel.findMetric('db.client.connection.wait_time');
    expect(metric).toBeDefined();
    const point = metric!.dataPoints[0] as any;
    expect(point.value.count).toBe(1);
    expect(point.value.sum).toBeGreaterThanOrEqual(0.01);
    expect(point.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.client.connection.pool.name': 'db.internal',
      'error.type': 'ETIMEDOUT',
    });
  });

  it('keeps failed and successful waits in separate series', async () => {
    const { driver, fakeDriver } = makeDriver();
    await driver.acquireConnection();
    fakeDriver.acquireError = new TypeError('pool destroyed');
    await expect(driver.acquireConnection()).rejects.toThrow('pool destroyed');
    const metric = await otel.findMetric('db.client.connection.wait_time');
    // Default (string) ordering is intended: `undefined` sorts last.
    // oxlint-disable-next-line typescript/require-array-sort-compare
    const types = metric!.dataPoints.map((p: any) => p.attributes['error.type']).sort();
    expect(types).toEqual(['TypeError', undefined]);
  });

  it('still rethrows the original acquire error when error.type cannot be read', async () => {
    const { driver, fakeDriver } = makeDriver();
    const hostile = new Error('boom');
    Object.defineProperty(hostile, 'code', {
      get() {
        throw new Error('hostile getter');
      },
    });
    fakeDriver.acquireError = hostile;
    await expect(driver.acquireConnection()).rejects.toBe(hostile);
  });

  it('rethrows a failed acquire unchanged when metrics are disabled', async () => {
    const { driver, fakeDriver } = makeDriver({ metrics: false });
    const error = new Error('pool exhausted');
    fakeDriver.acquireError = error;
    await expect(driver.acquireConnection()).rejects.toBe(error);
    expect(await otel.findMetric('db.client.connection.wait_time')).toBeUndefined();
  });

  it('records no wait_time metric when metrics are disabled', async () => {
    const { driver } = makeDriver({ metrics: false });
    await driver.acquireConnection();
    expect(await otel.findMetric('db.client.connection.wait_time')).toBeUndefined();
  });

  it('records the wait_time value in seconds reflecting the real elapsed wait', async () => {
    const { driver, fakeDriver } = makeDriver();
    fakeDriver.acquireDelayMs = 15;
    await driver.acquireConnection();
    const metric = await otel.findMetric('db.client.connection.wait_time');
    const point = metric!.dataPoints[0] as any;
    // Guards the ms→s conversion: a double-conversion or dropped measurement
    // would record ~0.000015 or 0, a missed conversion would record ~15.
    expect(point.value.sum).toBeGreaterThanOrEqual(0.01);
    expect(point.value.sum).toBeLessThan(2);
  });

  it('always passes the INNER connection to the inner driver', async () => {
    const { driver, fakeDriver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await driver.commitTransaction(connection);
    await driver.beginTransaction(connection, {});
    await driver.rollbackTransaction(connection);
    await driver.releaseConnection(connection);
    expect(fakeDriver.calls.filter((c) => c.endsWith(':WRAPPED'))).toEqual([]);
  });
});

describe('ObservedDriver transaction spans', () => {
  it('wraps begin→commit in a TRANSACTION span with query spans as children', async () => {
    const { driver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await connection.executeQuery(SELECT);
    await driver.commitTransaction(connection);

    const spans = otel.spanExporter.getFinishedSpans();
    const txSpan = spans.find((s) => s.name === 'TRANSACTION')!;
    const querySpan = spans.find((s) => s.name === 'SELECT orders')!;
    expect(txSpan).toBeDefined();
    expect(txSpan.kind).toBe(SpanKind.CLIENT);
    expect(txSpan.attributes['kysely.transaction.outcome']).toBe('committed');
    expect(querySpan.parentSpanContext?.spanId).toBe(txSpan.spanContext().spanId);
  });

  it('marks rollback outcome', async () => {
    const { driver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await driver.rollbackTransaction(connection);
    const txSpan = otel.spanExporter.getFinishedSpans().find((s) => s.name === 'TRANSACTION')!;
    expect(txSpan.attributes['kysely.transaction.outcome']).toBe('rolled_back');
  });

  it('ends the span with begin_failed outcome and error status when begin fails', async () => {
    const { driver, fakeDriver } = makeDriver();
    const connection = await driver.acquireConnection();
    fakeDriver.beginTransaction = async () => {
      throw new Error('begin failed');
    };
    await expect(driver.beginTransaction(connection, {})).rejects.toThrow('begin failed');
    const txSpan = otel.spanExporter.getFinishedSpans().find((s) => s.name === 'TRANSACTION')!;
    expect(txSpan.attributes['kysely.transaction.outcome']).toBe('begin_failed');
    expect(txSpan.status.code).toBe(SpanStatusCode.ERROR);
    expect((connection as ObservedConnection).transactionSpan).toBeUndefined();
  });

  it('marks commit_failed outcome and records the error, rethrowing, when commit throws', async () => {
    const { driver, fakeDriver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    fakeDriver.commitTransaction = async () => {
      throw new Error('commit boom');
    };
    await expect(driver.commitTransaction(connection)).rejects.toThrow('commit boom');
    const txSpan = otel.spanExporter.getFinishedSpans().find((s) => s.name === 'TRANSACTION')!;
    expect(txSpan.attributes['kysely.transaction.outcome']).toBe('commit_failed');
    expect(txSpan.status.code).toBe(SpanStatusCode.ERROR);
    expect((connection as ObservedConnection).transactionSpan).toBeUndefined();
  });

  it('marks rollback_failed outcome and records the error, rethrowing, when rollback throws', async () => {
    const { driver, fakeDriver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    fakeDriver.rollbackTransaction = async () => {
      throw new Error('rollback boom');
    };
    await expect(driver.rollbackTransaction(connection)).rejects.toThrow('rollback boom');
    const txSpan = otel.spanExporter.getFinishedSpans().find((s) => s.name === 'TRANSACTION')!;
    expect(txSpan.attributes['kysely.transaction.outcome']).toBe('rollback_failed');
    expect(txSpan.status.code).toBe(SpanStatusCode.ERROR);
    expect((connection as ObservedConnection).transactionSpan).toBeUndefined();
  });

  it('emits no transaction spans when disabled', async () => {
    const { driver } = makeDriver({ transactions: false });
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await driver.commitTransaction(connection);
    expect(
      otel.spanExporter.getFinishedSpans().find((s) => s.name === 'TRANSACTION'),
    ).toBeUndefined();
  });

  it('queries outside a transaction have no TRANSACTION parent', async () => {
    const { driver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await driver.commitTransaction(connection);
    await connection.executeQuery(SELECT);
    const querySpan = otel.spanExporter.getFinishedSpans().find((s) => s.name === 'SELECT orders')!;
    expect(querySpan.parentSpanContext).toBeUndefined();
  });

  it('parents queries to a user-created span inside the transaction, not TRANSACTION', async () => {
    const { driver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    const tracer = trace.getTracer('user');
    await tracer.startActiveSpan('user-step', async (userSpan) => {
      await connection.executeQuery(SELECT);
      userSpan.end();
    });
    await driver.commitTransaction(connection);

    const spans = otel.spanExporter.getFinishedSpans();
    const querySpan = spans.find((s) => s.name === 'SELECT orders')!;
    const userSpan = spans.find((s) => s.name === 'user-step')!;
    expect(querySpan.parentSpanContext?.spanId).toBe(userSpan.spanContext().spanId);
  });

  it('keeps the caller context for queries inside the transaction', async () => {
    const key = createContextKey('caller');
    const seen: unknown[] = [];
    const { driver } = makeDriver({}, () => {
      seen.push(context.active().getValue(key));
      return { rows: [] };
    });
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await context.with(context.active().setValue(key, 'value'), () =>
      connection.executeQuery(SELECT),
    );
    await driver.commitTransaction(connection);

    expect(seen).toEqual(['value']);
    const spans = otel.spanExporter.getFinishedSpans();
    const txSpan = spans.find((s) => s.name === 'TRANSACTION')!;
    const querySpan = spans.find((s) => s.name === 'SELECT orders')!;
    expect(querySpan.parentSpanContext?.spanId).toBe(txSpan.spanContext().spanId);
  });

  it.each(['commitTransaction', 'rollbackTransaction'] as const)(
    'runs begin and %s in the TRANSACTION span context',
    async (finish) => {
      const { driver, fakeDriver } = makeDriver();
      const active: Array<string | undefined> = [];
      const record = async () => {
        active.push(trace.getSpan(context.active())?.spanContext().spanId);
      };
      fakeDriver.beginTransaction = record;
      fakeDriver[finish] = record;
      const connection = await driver.acquireConnection();
      await driver.beginTransaction(connection, {});
      await driver[finish](connection);
      const { spanId } = otel.spanExporter.getFinishedSpans()[0]!.spanContext();
      expect(active).toEqual([spanId, spanId]);
    },
  );

  it('stamps connection-level attributes on transaction spans', async () => {
    const { driver } = makeDriver({
      namespace: 'shop',
      serverAddress: 'db.internal',
      serverPort: 5432,
    });
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    await driver.commitTransaction(connection);
    const txSpan = otel.spanExporter.getFinishedSpans().find((s) => s.name === 'TRANSACTION')!;
    expect(txSpan.attributes['db.namespace']).toBe('shop');
    expect(txSpan.attributes['server.address']).toBe('db.internal');
    expect(txSpan.attributes['server.port']).toBe(5432);
  });
});

describe('ObservedDriver savepoint forwarding (Kysely 0.28+)', () => {
  type SavepointFn = (c: DatabaseConnection, name: string, compile: unknown) => Promise<void>;

  function makeSavepointDriver() {
    const calls: Array<{ method: string; unwrapped: boolean; name: string }> = [];
    const inner = new FakeDriver(() => ({ rows: [] }));
    const record =
      (method: string): SavepointFn =>
      async (c, name) => {
        calls.push({ method, unwrapped: c === inner.connection, name });
      };
    // Present only on Kysely 0.28+ drivers; ObservedDriver reads them in its
    // constructor and forwards to the inner driver with the connection unwrapped.
    const withSavepoints = inner as FakeDriver & {
      savepoint: SavepointFn;
      rollbackToSavepoint: SavepointFn;
      releaseSavepoint: SavepointFn;
    };
    withSavepoints.savepoint = record('savepoint');
    withSavepoints.rollbackToSavepoint = record('rollbackToSavepoint');
    withSavepoints.releaseSavepoint = record('releaseSavepoint');

    const options = normalizeOptions({});
    const driver = new ObservedDriver(withSavepoints, {
      options,
      analyze: createAnalyzer(options),
      tracer: trace.getTracer('test'),
      dbSystem: 'postgresql',
    });
    return { driver, calls };
  }

  it('forwards each savepoint call to the inner driver, unwrapping the connection', async () => {
    const { driver, calls } = makeSavepointDriver();
    const connection = await driver.acquireConnection(); // wrapped ObservedConnection
    const compile = (() => {}) as unknown;
    await driver.savepoint!(connection, 'sp1', compile as never);
    await driver.rollbackToSavepoint!(connection, 'sp1', compile as never);
    await driver.releaseSavepoint!(connection, 'sp1', compile as never);
    expect(calls).toEqual([
      { method: 'savepoint', unwrapped: true, name: 'sp1' },
      { method: 'rollbackToSavepoint', unwrapped: true, name: 'sp1' },
      { method: 'releaseSavepoint', unwrapped: true, name: 'sp1' },
    ]);
  });

  it('leaves savepoint members undefined when the inner driver lacks them', () => {
    const { driver } = makeDriver(); // FakeDriver defines no savepoint methods
    expect(driver.savepoint).toBeUndefined();
    expect(driver.rollbackToSavepoint).toBeUndefined();
    expect(driver.releaseSavepoint).toBeUndefined();
  });
});

describe('ObservedDriver transaction span backstop', () => {
  it('ends a TRANSACTION span left open at release as released_unfinished', async () => {
    const { driver } = makeDriver();
    const connection = await driver.acquireConnection();
    await driver.beginTransaction(connection, {});
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0);

    await driver.releaseConnection(connection); // no commit or rollback first
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe('TRANSACTION');
    expect(spans[0]!.attributes['kysely.transaction.outcome']).toBe('released_unfinished');
    expect(spans[0]!.status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it('does not parent later queries on the reused connection to the dead TRANSACTION', async () => {
    const { driver } = makeDriver();
    const first = await driver.acquireConnection();
    await driver.beginTransaction(first, {});
    await driver.releaseConnection(first);

    const second = await driver.acquireConnection();
    expect(second).toBe(first); // same wrapper for the same inner connection
    await second.executeQuery(SELECT);
    const query = otel.spanExporter.getFinishedSpans().find((s) => s.name === 'SELECT orders')!;
    expect(query.parentSpanContext).toBeUndefined();
  });
});

describe('ObservedDriver stream span backstop', () => {
  it('ends abandoned stream spans when the connection is released', async () => {
    const { driver } = makeDriver({}, () => ({ rows: [{ id: 1 }, { id: 2 }] }));
    const connection = (await driver.acquireConnection()) as ObservedConnection;
    const iterator = connection.streamQuery(SELECT, 1);
    await iterator.next(); // start the stream, then abandon it without return()
    expect(otel.spanExporter.getFinishedSpans()).toHaveLength(0);
    await driver.releaseConnection(connection);
    const spans = otel.spanExporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes['kysely.stream.outcome']).toBe('released_unfinished');
  });
});
