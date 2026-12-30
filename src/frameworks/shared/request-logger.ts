import {
  attachLoggerInternals,
  createLoggerWithSource,
  createStructuredLogForLogger,
  type BlypLogger,
} from '../../core/logger';
import type { StructuredLog } from '../../core/structured-log';
import {
  getActiveRequestTraceId,
  markStructuredCollectorActive,
  markStructuredLogEmitted,
  setActiveRequestLogger,
} from './request-context';
import type { RequestScopedLoggerOptions } from '../../types/frameworks/request-logger';

export type { RequestScopedLoggerOptions } from '../../types/frameworks/request-logger';

// Cache only the logger methods bound to a source and sink. Each request
// still owns its wrapper, structured callbacks and active context.
const scopedBases = new WeakMap<BlypLogger, BlypLogger>();

export function createRequestScopedLogger(
  logger: BlypLogger,
  options: RequestScopedLoggerOptions = {}
): BlypLogger {
  let scopedLogger = scopedBases.get(logger);
  if (!scopedLogger) {
    scopedLogger = createLoggerWithSource(logger, 'request-scoped');
    scopedBases.set(logger, scopedLogger);
  }
  const requestScopedLogger = attachLoggerInternals({
    ...scopedLogger,
    createStructuredLog: (
      groupId: string,
      initial?: Record<string, unknown>
    ): StructuredLog => {
      return createStructuredLogForLogger(requestScopedLogger, groupId, {
        initialFields: initial,
        resolveDefaultFields: () => {
          const traceId = getActiveRequestTraceId();
          return {
            ...(options.resolveStructuredFields?.() ?? {}),
            ...(traceId ? { traceId } : {}),
          };
        },
        onCreate: () => {
          markStructuredCollectorActive();
        },
        onEmit: () => {
          markStructuredLogEmitted();
          options.onStructuredEmit?.();
        },
      });
    },
    child(bindings) {
      return createRequestScopedLogger(scopedLogger.child(bindings), options);
    },
  }, scopedLogger);

  setActiveRequestLogger(requestScopedLogger);
  return requestScopedLogger;
}
