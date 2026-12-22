import type { Attributes, MeterProvider, TracerProvider } from '@opentelemetry/api';
import type { QueryContext } from './analysis/analyze.js';
import { warnLimited } from './otel/diagnostics.js';

const DEFAULT_MAX_QUERY_TEXT_LENGTH = 4096;

export interface MetricsOptions {
  /** Emit the db.client.operation.duration histogram. Default true. */
  operationDuration?: boolean;
  /** Emit the db.client.connection.wait_time histogram. Default true. */
  connectionWaitTime?: boolean;
}

export interface KyselyOtelOptions {
  /** Kill switch. When false, observeDialect returns the dialect untouched. Default true. */
  enabled?: boolean;
  /** Override db.system.name auto-detection (e.g. 'postgresql'). */
  dbSystem?: string;
  /** Emitted as db.namespace on spans and metrics (e.g. the database name). Not auto-detectable from a dialect. */
  namespace?: string;
  /** Emitted as server.address on spans and metrics (e.g. the DB host). */
  serverAddress?: string;
  /** Emitted as server.port on spans and metrics. */
  serverPort?: number;
  /** db.client.connection.pool.name on the wait_time metric. Default: derived
   *  as serverAddress[:serverPort][/namespace], falling back to the db system
   *  name. Set this when several pools share one endpoint (e.g. read-write vs
   *  read-only) so their series stay separable. */
  poolName?: string;
  /** db.query.text emission. Default 'sanitized'. */
  queryText?: 'off' | 'sanitized' | 'parameterized';
  /** Max chars for db.query.text and db.query.fingerprint. Must be a finite
   *  non-negative number (fractions truncate); invalid values fall back to the
   *  default with a diagnostic warning. Default 4096. */
  maxQueryTextLength?: number;
  fingerprint?: boolean;
  summary?: boolean;
  tables?: boolean;
  hash?: boolean;
  /** Metric emission: `true`/`false` gates all histograms together, or pass
   *  an object to gate db.client.operation.duration and
   *  db.client.connection.wait_time independently. Default true (all). */
  metrics?: boolean | MetricsOptions;
  /** Emit TRANSACTION spans. Default true. */
  transactions?: boolean;
  /** span.recordException on query failure. Default true. */
  recordExceptions?: boolean;
  /** Set error.message as the span status message on failure. Default true.
   *  Driver error text can echo a submitted value (e.g. constraint messages);
   *  set false — together with recordExceptions: false — for a strict
   *  no-value-capture posture. */
  recordErrorMessages?: boolean;
  /** Skip observing a query (no span, no metric) by returning false.
   *  Fail-open: a throwing filter observes the query anyway. */
  shouldObserve?: (ctx: QueryContext) => boolean;
  /** Custom attributes hook. Failures are swallowed. Cardinality/PII is the caller's responsibility. */
  attributes?: (ctx: QueryContext) => Attributes;
  /** Extra query-text scrubbing, runs last in all emitting modes. Throwing, or
   *  returning a non-string, omits db.query.text. Does NOT affect
   *  db.query.fingerprint, which carries the same sanitized text: set
   *  `fingerprint: false` too if that text must not be exported. */
  redact?: (sql: string) => string;
  /** Use this TracerProvider instead of the global @opentelemetry/api registry. */
  tracerProvider?: TracerProvider;
  /** Use this MeterProvider instead of the global @opentelemetry/api registry. */
  meterProvider?: MeterProvider;
}

export interface NormalizedOptions {
  readonly enabled: boolean;
  readonly dbSystem?: string;
  readonly namespace?: string;
  readonly serverAddress?: string;
  readonly serverPort?: number;
  readonly poolName?: string;
  readonly queryText: 'off' | 'sanitized' | 'parameterized';
  readonly maxQueryTextLength: number;
  readonly fingerprint: boolean;
  readonly summary: boolean;
  readonly tables: boolean;
  readonly hash: boolean;
  readonly metrics: Readonly<Required<MetricsOptions>>;
  readonly transactions: boolean;
  readonly recordExceptions: boolean;
  readonly recordErrorMessages: boolean;
  readonly shouldObserve?: (ctx: QueryContext) => boolean;
  readonly attributes?: (ctx: QueryContext) => Attributes;
  readonly redact?: (sql: string) => string;
  readonly tracerProvider?: TracerProvider;
  readonly meterProvider?: MeterProvider;
}

/** An unrecognized mode (a plain-JS caller's typo, or a value plumbed from
 *  env/JSON config) must degrade to the SAFE default, never fall through to
 *  'parameterized' — that would silently emit raw SQL. */
function normalizeQueryText(
  value: KyselyOtelOptions['queryText'] | null,
): NormalizedOptions['queryText'] {
  // == null matches undefined AND null, preserving the pre-validation
  // `?? 'sanitized'` semantics: an absent value is not a typo, so no warning.
  if (value == null) return 'sanitized';
  if (value === 'off' || value === 'sanitized' || value === 'parameterized') return value;
  warnLimited('invalid queryText option; using "sanitized"', value);
  return 'sanitized';
}

/** A negative value has surprising String.prototype.slice semantics (-1 keeps
 *  all but the last char) and Infinity removes the cap entirely — both defeat
 *  the intended bound, so invalid input falls back to the default loudly. */
function normalizeMaxQueryTextLength(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_QUERY_TEXT_LENGTH;
  if (!Number.isFinite(value) || value < 0) {
    warnLimited('invalid maxQueryTextLength; using default 4096', value);
    return DEFAULT_MAX_QUERY_TEXT_LENGTH;
  }
  return Math.trunc(value);
}

/** Warning per boolean option. Static literals: warnLimited keys its rate
 *  limit on the context string, so it must never be built dynamically. */
const INVALID_BOOLEAN = {
  enabled: 'invalid enabled option (expected a boolean); using true',
  fingerprint: 'invalid fingerprint option (expected a boolean); using true',
  summary: 'invalid summary option (expected a boolean); using true',
  tables: 'invalid tables option (expected a boolean); using true',
  hash: 'invalid hash option (expected a boolean); using true',
  transactions: 'invalid transactions option (expected a boolean); using true',
  recordExceptions: 'invalid recordExceptions option (expected a boolean); using false',
  recordErrorMessages: 'invalid recordErrorMessages option (expected a boolean); using false',
  operationDuration: 'invalid metrics.operationDuration option (expected a boolean); using true',
  connectionWaitTime: 'invalid metrics.connectionWaitTime option (expected a boolean); using true',
} as const;

/** Bare truthiness would read the string "false" (env/JSON config) as true.
 *  An absent value (undefined or null) takes the default silently; anything
 *  else that is not a boolean warns and takes `invalid`, which the two
 *  error-capture options set to false: they gate driver error text, which
 *  can echo submitted values, so a misconfiguration must not enable them. */
export function normalizeBoolean(
  value: unknown,
  option: keyof typeof INVALID_BOOLEAN,
  defaultValue: boolean,
  invalid: boolean = defaultValue,
): boolean {
  if (typeof value === 'boolean') return value;
  if (value == null) return defaultValue;
  warnLimited(INVALID_BOOLEAN[option], value);
  return invalid;
}

export function normalizeOptions(options: KyselyOtelOptions = {}): NormalizedOptions {
  return {
    enabled: normalizeBoolean(options.enabled, 'enabled', true),
    ...(options.dbSystem !== undefined && { dbSystem: options.dbSystem }),
    ...(options.namespace !== undefined && { namespace: options.namespace }),
    ...(options.serverAddress !== undefined && { serverAddress: options.serverAddress }),
    ...(options.serverPort !== undefined && { serverPort: options.serverPort }),
    ...(options.poolName !== undefined && { poolName: options.poolName }),
    queryText: normalizeQueryText(options.queryText),
    maxQueryTextLength: normalizeMaxQueryTextLength(options.maxQueryTextLength),
    fingerprint: normalizeBoolean(options.fingerprint, 'fingerprint', true),
    summary: normalizeBoolean(options.summary, 'summary', true),
    tables: normalizeBoolean(options.tables, 'tables', true),
    hash: normalizeBoolean(options.hash, 'hash', true),
    metrics: normalizeMetrics(options.metrics),
    transactions: normalizeBoolean(options.transactions, 'transactions', true),
    recordExceptions: normalizeBoolean(options.recordExceptions, 'recordExceptions', true, false),
    recordErrorMessages: normalizeBoolean(
      options.recordErrorMessages,
      'recordErrorMessages',
      true,
      false,
    ),
    ...(options.shouldObserve !== undefined && { shouldObserve: options.shouldObserve }),
    ...(options.attributes !== undefined && { attributes: options.attributes }),
    ...(options.redact !== undefined && { redact: options.redact }),
    ...(options.tracerProvider !== undefined && { tracerProvider: options.tracerProvider }),
    ...(options.meterProvider !== undefined && { meterProvider: options.meterProvider }),
  };
}

/** `typeof metrics === 'object'` alone would send 0 or '' (a plain-JS
 *  caller's "off") down the per-metric branch, where both histograms default
 *  on silently. Only a real object takes that branch. */
function normalizeMetrics(
  metrics: boolean | MetricsOptions | undefined,
): Readonly<Required<MetricsOptions>> {
  if (typeof metrics === 'boolean') {
    return { operationDuration: metrics, connectionWaitTime: metrics };
  }
  if (metrics != null && typeof metrics !== 'object') {
    warnLimited('invalid metrics option (expected a boolean or an object); using true', metrics);
  }
  const perMetric: MetricsOptions = metrics != null && typeof metrics === 'object' ? metrics : {};
  return {
    operationDuration: normalizeBoolean(perMetric.operationDuration, 'operationDuration', true),
    connectionWaitTime: normalizeBoolean(perMetric.connectionWaitTime, 'connectionWaitTime', true),
  };
}
