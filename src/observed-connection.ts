import {
  context,
  SpanKind,
  trace,
  type Attributes,
  type Context,
  type Histogram,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import type { CompiledQuery, DatabaseConnection, QueryResult } from 'kysely';
import type { Analyzer, QueryContext } from './analysis/analyze.js';
import type { NormalizedOptions } from './options.js';
import {
  ATTR_ACQUIRE_DURATION,
  ATTR_AFFECTED_ROWS,
  ATTR_RETURNED_ROWS,
  ATTR_STREAM_OUTCOME,
  buildQueryAttributes,
} from './otel/attributes.js';
import { recordDuration } from './otel/metrics.js';
import { warnLimited } from './otel/diagnostics.js';
import { recordError, safeEnd } from './otel/spans.js';

export interface ObservedConnectionDeps {
  readonly options: NormalizedOptions;
  readonly analyze: Analyzer;
  readonly tracer: Tracer;
  readonly histogram?: Histogram;
  /** Connection-pool wait_time histogram; recorded by ObservedDriver on
   *  acquire against the pre-resolved, frozen waitTimeAttributes. */
  readonly waitTimeHistogram?: Histogram;
  readonly waitTimeAttributes?: Attributes;
  readonly dbSystem: string;
}

interface StartedQuery {
  readonly span: Span;
  readonly ctx: QueryContext;
  readonly spanContext: Context;
  readonly startTime: number;
}

export class ObservedConnection implements DatabaseConnection {
  /** Transaction state, managed by ObservedDriver (Task 14). Declared
   *  `| undefined` (not optional) because they are explicitly assigned
   *  undefined, which exactOptionalPropertyTypes forbids on `?:` fields. */
  transactionSpan: Span | undefined = undefined;
  /** Span active when the transaction began; when the active span at query
   *  time differs, the user opened their own span inside the callback. */
  transactionParentSpan: Span | undefined = undefined;
  /** Set by ObservedDriver on acquire; consumed by the FIRST query on the
   *  lease whether or not that query is observed — never carried over to a
   *  later span (that would misattribute the wait). Trace-only signal; the
   *  wait_time histogram is the metrics-side equivalent. */
  acquireDurationMs: number | undefined = undefined;
  /** endSpan closures of streams still open on this connection; drained by
   *  endOpenStreamSpans() when the lease ends (abandoned manual iterators). */
  readonly #openStreamEnders = new Set<(error?: unknown, forced?: boolean) => void>();

  // Optional Kysely 0.29 members, forwarded only when the inner connection has them.
  cancelQuery?: NonNullable<DatabaseConnection['cancelQuery']>;
  collectSessionInfo?: NonNullable<DatabaseConnection['collectSessionInfo']>;
  killSession?: NonNullable<DatabaseConnection['killSession']>;

  constructor(
    readonly inner: DatabaseConnection,
    private readonly deps: ObservedConnectionDeps,
  ) {
    if (inner.cancelQuery) this.cancelQuery = (provider) => inner.cancelQuery!(provider);
    if (inner.collectSessionInfo) this.collectSessionInfo = () => inner.collectSessionInfo!();
    if (inner.killSession) this.killSession = (provider) => inner.killSession!(provider);
  }

  async executeQuery<R>(
    compiledQuery: CompiledQuery,
    options?: Parameters<DatabaseConnection['executeQuery']>[1],
  ): Promise<QueryResult<R>> {
    const started = this.startQuery(compiledQuery);
    if (!started) return this.inner.executeQuery<R>(compiledQuery, options);

    const { span, spanContext } = started;
    try {
      const result = await context.with(spanContext, () =>
        this.inner.executeQuery<R>(compiledQuery, options),
      );
      this.finishSuccess(started);
      setResultAttributes(span, result);
      return result;
    } catch (error) {
      this.finishFailure(started, error);
      throw error;
    } finally {
      safeEnd(span);
    }
  }

  streamQuery<R>(
    compiledQuery: CompiledQuery,
    chunkSize: number,
    options?: Parameters<DatabaseConnection['streamQuery']>[2],
  ): AsyncIterableIterator<QueryResult<R>> {
    const started = this.startQuery(compiledQuery);
    if (!started) return this.inner.streamQuery<R>(compiledQuery, chunkSize, options);

    const { span, spanContext } = started;
    // Built-in dialects use async generators (never throw here), but the
    // interface permits a plain method that throws synchronously — without
    // this guard that span would leak open, unregistered in #openStreamEnders.
    let inner: AsyncIterableIterator<QueryResult<R>>;
    try {
      inner = context.with(spanContext, () =>
        this.inner.streamQuery<R>(compiledQuery, chunkSize, options),
      );
    } catch (error) {
      this.finishFailure(started, error);
      safeEnd(span);
      throw error;
    }
    let rowCount = 0;
    let ended = false;

    const endSpan = (error?: unknown, forced = false): void => {
      if (ended) return;
      ended = true;
      this.#openStreamEnders.delete(endSpan);
      try {
        if (error === undefined) {
          try {
            span.setAttribute(ATTR_RETURNED_ROWS, rowCount);
          } catch (e) {
            warnLimited('failed to set stream row-count attribute', e);
          }
          if (forced) {
            try {
              span.setAttribute(ATTR_STREAM_OUTCOME, 'released_unfinished');
            } catch (e) {
              warnLimited('failed to set stream outcome attribute', e);
            }
            // No metric on forced close: an abandoned stream has no meaningful
            // operation duration; recording lease-time as a success would pollute
            // the db.client.operation.duration histogram.
          } else {
            this.finishSuccess(started);
          }
        } else {
          this.finishFailure(started, error);
        }
      } finally {
        safeEnd(span);
      }
    };
    this.#openStreamEnders.add(endSpan);

    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      async next(): Promise<IteratorResult<QueryResult<R>>> {
        try {
          const result = await context.with(spanContext, () => inner.next());
          if (result.done) {
            endSpan();
          } else if (Array.isArray(result.value?.rows)) {
            rowCount += result.value.rows.length;
          }
          return result;
        } catch (error) {
          endSpan(error);
          throw error;
        }
      },
      // return()/throw() run the inner iterator's cleanup (e.g. pg's
      // cursor.close() in a finally) — part of the operation the caller
      // observes. So cleanup runs under the query span's context, and the
      // span ends only after it settles, recording a cleanup failure.
      async return(value?: unknown): Promise<IteratorResult<QueryResult<R>>> {
        try {
          const result = inner.return
            ? await context.with(spanContext, () => inner.return!(value))
            : { done: true as const, value: undefined };
          endSpan();
          return result;
        } catch (cleanupError) {
          endSpan(cleanupError);
          throw cleanupError;
        }
      },
      async throw(error?: unknown): Promise<IteratorResult<QueryResult<R>>> {
        const reason = error ?? new Error('stream aborted');
        try {
          // `reason` is forwarded verbatim, whatever its type, per the iterator protocol.
          // oxlint-disable-next-line typescript/only-throw-error
          if (!inner.throw) throw reason;
          const result = await context.with(spanContext, () => inner.throw!(reason));
          // An inner iterator that handles the error may keep streaming (done
          // is false): the span then stays open and ends with the stream.
          if (result.done) {
            endSpan(reason);
          } else if (Array.isArray(result.value?.rows)) {
            rowCount += result.value.rows.length;
          }
          return result;
        } catch (thrown) {
          endSpan(thrown);
          throw thrown;
        }
      },
    };
  }

  /** Defensive backstop: a stream span must never outlive its connection
   *  lease. Called by ObservedDriver.releaseConnection. */
  endOpenStreamSpans(): void {
    for (const end of Array.from(this.#openStreamEnders)) end(undefined, true);
  }

  private startQuery(compiledQuery: CompiledQuery): StartedQuery | undefined {
    // Consumed before any filtering or analysis so an unobserved first query
    // still spends the value: it must never leak onto a later query's span.
    const acquireDurationMs = this.acquireDurationMs;
    this.acquireDurationMs = undefined;
    try {
      const ctx = this.deps.analyze(compiledQuery);
      if (
        this.deps.options.shouldObserve &&
        !safeShouldObserve(this.deps.options.shouldObserve, ctx)
      ) {
        return undefined;
      }
      const parent = this.pickParent();
      const attributes = buildQueryAttributes(ctx, this.deps.dbSystem, this.deps.options);
      if (acquireDurationMs !== undefined) attributes[ATTR_ACQUIRE_DURATION] = acquireDurationMs;
      const span = this.deps.tracer.startSpan(
        ctx.summary,
        { kind: SpanKind.CLIENT, attributes },
        parent,
      );
      return { span, ctx, spanContext: trace.setSpan(parent, span), startTime: performance.now() };
    } catch (error) {
      warnLimited('query span creation failed (query executed unobserved)', error);
      return undefined;
    }
  }

  /** Inside a transaction, parent queries to the TRANSACTION span — unless
   *  the user opened their own span since BEGIN, in which case their
   *  hierarchy wins (the TRANSACTION span can never be in the ambient
   *  context, so the two lineages cannot be combined). Only the span is
   *  replaced: baggage, tracing suppression and anything else the caller put
   *  in the active context since BEGIN still applies. */
  private pickParent(): Context {
    const active = context.active();
    if (this.transactionSpan === undefined) return active;
    return trace.getSpan(active) === this.transactionParentSpan
      ? trace.setSpan(active, this.transactionSpan)
      : active;
  }

  private finishSuccess({ ctx, spanContext, startTime }: StartedQuery): void {
    try {
      if (this.deps.histogram) {
        recordDuration(
          this.deps.histogram,
          ctx,
          this.deps.dbSystem,
          this.deps.options,
          performance.now() - startTime,
          undefined,
          spanContext,
        );
      }
    } catch (error) {
      warnLimited('failed to record duration metric', error);
    }
  }

  private finishFailure({ span, ctx, spanContext, startTime }: StartedQuery, error: unknown): void {
    try {
      const errType = recordError(span, error, this.deps.options);
      if (this.deps.histogram) {
        recordDuration(
          this.deps.histogram,
          ctx,
          this.deps.dbSystem,
          this.deps.options,
          performance.now() - startTime,
          errType,
          spanContext,
        );
      }
    } catch (err) {
      warnLimited('failed to record query failure telemetry', err);
    }
  }
}

function safeShouldObserve(filter: (ctx: QueryContext) => boolean, ctx: QueryContext): boolean {
  try {
    // Only an explicit false skips; a filter that returns nothing must not
    // silently disable instrumentation.
    return filter(ctx) !== false;
  } catch (error) {
    warnLimited('shouldObserve filter threw; observing the query (fail-open)', error);
    return true; // fail-open: a broken filter must not disable instrumentation
  }
}

function setResultAttributes(span: Span, result: QueryResult<unknown>): void {
  try {
    if (Array.isArray(result.rows)) span.setAttribute(ATTR_RETURNED_ROWS, result.rows.length);
    if (result.numAffectedRows !== undefined) {
      span.setAttribute(ATTR_AFFECTED_ROWS, Number(result.numAffectedRows));
    }
  } catch (error) {
    warnLimited('failed to set result attributes', error);
  }
}
