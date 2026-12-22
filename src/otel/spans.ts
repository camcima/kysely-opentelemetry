import { SpanStatusCode, type Span } from '@opentelemetry/api';
import type { NormalizedOptions } from '../options.js';
import { ATTR_ERROR_TYPE } from './attributes.js';
import { warnLimited } from './diagnostics.js';

/** Semconv error.type: db error code, else error class name, else '_OTHER'.
 *  Tedious reports every failed SQL Server request as EREQUEST; the server's
 *  own error (2627 duplicate key, 1205 deadlock) is in `number`. */
export function errorType(error: unknown): string {
  if (error && typeof error === 'object') {
    const { code, number } = error as { code?: unknown; number?: unknown };
    if (code === 'EREQUEST' && typeof number === 'number') return String(number);
    if (typeof code === 'string' && code.length > 0) return code;
    if (error instanceof Error) return error.constructor.name;
  }
  return '_OTHER';
}

export function recordError(span: Span, error: unknown, options: NormalizedOptions): string {
  const type = errorType(error);
  span.setAttribute(ATTR_ERROR_TYPE, type);
  span.setStatus({
    code: SpanStatusCode.ERROR,
    ...(options.recordErrorMessages && error instanceof Error && { message: error.message }),
  });
  if (options.recordExceptions && error instanceof Error) span.recordException(error);
  return type;
}

/** Ends a span without ever throwing. The SDK does not guard span
 *  processors, so a failing onEnd escapes span.end(); called from a
 *  `finally`, that would replace the query's result or its original error
 *  (and could make a committed transaction look failed, inviting a retry). */
export function safeEnd(span: Span): void {
  try {
    span.end();
  } catch (error) {
    warnLimited('failed to end span', error);
  }
}
