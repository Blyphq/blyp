import { readCustomProps } from '../../shared/custom-props';
import { workerCloud } from './cloud';
import { captureLogSource } from '../../shared/source-location';
import {
  buildClientDetails,
  buildInfoLogMessage,
  buildRequestLogData,
  createRequestLike,
  extractPathname,
  isErrorStatus,
  toErrorLike,
  type HttpRequestLog,
  type RequestLike,
} from '../shared/http';
import { createStructuredLog } from '../../core/structured-log';
import {
  resolveRedactionConfig,
  sanitizeLogMessage,
  sanitizeLogValue,
} from '../../shared/redaction';
import type {
  WorkersCloudOptions,
  WorkersConsoleMethod,
  WorkersEmitOptions,
  WorkersLoggerConfig,
  WorkersLogLevel,
  WorkersRequestLogger,
  WorkersLoggerState,
} from '../../types/frameworks/workers';

let workersLoggerState: WorkersLoggerState = {};

function serializeMessage(message: unknown): string {
  return sanitizeLogMessage(message, workersLoggerState.redact ?? resolveRedactionConfig());
}

function normalizeStructuredData(message: unknown, args: unknown[]): unknown {
  if (typeof message === 'string') {
    if (args.length === 0) {
      return undefined;
    }

    return args.length === 1 ? args[0] : args;
  }

  const values = [message, ...args];
  return values.length === 1 ? values[0] : values;
}

function getConsoleMethod(level: WorkersLogLevel): WorkersConsoleMethod {
  switch (level) {
    case 'debug':
      return 'debug';
    case 'warn':
    case 'warning':
      return 'warn';
    case 'error':
    case 'critical':
      return 'error';
    case 'table':
    case 'success':
      return 'log';
    case 'info':
    default:
      return 'info';
  }
}

function writeConsole(method: WorkersConsoleMethod, message: string, payload?: unknown): void {
  if (typeof console === 'undefined') {
    return;
  }

  const logger = console[method] ?? console.info;
  if (payload === undefined) {
    logger.call(console, message);
    return;
  }

  logger.call(console, message, payload);
}

function writeStructuredConsole(
  level: WorkersLogLevel,
  message: string,
  payload: Record<string, unknown>
): void {
  writeConsole(
    getConsoleMethod(level),
    sanitizeLogMessage(message, workersLoggerState.redact ?? resolveRedactionConfig()),
    sanitizeLogValue(payload, workersLoggerState.redact ?? resolveRedactionConfig())
  );
}

function buildRequestMetadata(request: RequestLike, path: string): Record<string, unknown> {
  return {
    method: request.method,
    url: path,
    ...buildClientDetails(request, path, workersLoggerState.redact ?? resolveRedactionConfig()),
  };
}

function createScopedPayload(
  request: RequestLike,
  path: string,
  fields: Record<string, unknown>,
  data: unknown
): Record<string, unknown> {
  return sanitizeLogValue({
    request: buildRequestMetadata(request, path),
    ...fields,
    ...(data === undefined ? {} : { data }),
  }, workersLoggerState.redact ?? resolveRedactionConfig()) as Record<string, unknown>;
}

function emitScopedLog(
  level: WorkersLogLevel,
  request: RequestLike,
  path: string,
  fields: Record<string, unknown>,
  message: unknown,
  args: unknown[],
  forward?: ReturnType<typeof workerCloud>,
  boundary?: Function,
): void {
  const payload = createScopedPayload(request, path, fields, normalizeStructuredData(message, args));
  const text = serializeMessage(message);
  writeConsole(getConsoleMethod(level), text, payload);
  if (forward) {
    const { request: metadata, data, ...extra } = payload;
    const values = data && typeof data === 'object' && !Array.isArray(data) ? data : { data };
    forward(level, text, { ...extra, ...values }, captureLogSource(boundary));
  }
}

function resolveEmitStatus(options: WorkersEmitOptions): number {
  return options.response?.status ?? options.status ?? (options.error ? 500 : 200);
}

function createEmitPayload(
  request: RequestLike,
  path: string,
  fields: Record<string, unknown>,
  startTime: number,
  options: WorkersEmitOptions
): HttpRequestLog {
  const statusCode = resolveEmitStatus(options);
  const errorLike = toErrorLike(options.error, statusCode);

  return buildRequestLogData(
    request,
    options.error || isErrorStatus(statusCode) ? 'http_error' : 'http_request',
    path,
    statusCode,
    Math.round(performance.now() - startTime),
    {
      ...fields,
      ...(errorLike
        ? {
            error: errorLike.message,
            stack: errorLike.stack,
            code: errorLike.code,
            why: errorLike.why,
            fix: errorLike.fix,
            link: errorLike.link,
            details: errorLike.details,
          }
        : {}),
    },
    workersLoggerState.redact ?? resolveRedactionConfig()
  );
}

function createScopedFields(request: Request): Record<string, unknown> {
  return {
    ...(sanitizeLogValue(workersLoggerState.env ?? {}, workersLoggerState.redact ?? resolveRedactionConfig()) as Record<string, unknown>),
    ...(sanitizeLogValue(
      readCustomProps(workersLoggerState.customProps, request),
      workersLoggerState.redact ?? resolveRedactionConfig()
    ) as Record<string, unknown>),
  };
}

export function initWorkersLogger(config: WorkersLoggerConfig = {}): void {
  workersLoggerState = {
    env: config.env ? { ...config.env } : undefined,
    customProps: config.customProps,
    redact: resolveRedactionConfig(undefined, config.redact),
  };
}

export function createWorkersLogger(request: Request, options?: WorkersCloudOptions): WorkersRequestLogger {
  const forward = options ? workerCloud(request, options) : undefined;
  const startTime = performance.now();
  const requestLike = createRequestLike(request.method, request.url, request.headers);
  const path = options?.route ?? extractPathname(request.url);
  const fields = createScopedFields(request);
  let emittedRecord: HttpRequestLog | undefined;

  const logger: WorkersRequestLogger = {
    set(extraFields) {
      Object.assign(fields, sanitizeLogValue(extraFields, workersLoggerState.redact ?? resolveRedactionConfig()));
      return logger;
    },

    emit(options: WorkersEmitOptions = {}) {
      if (emittedRecord) {
        return emittedRecord;
      }

      emittedRecord = createEmitPayload(requestLike, path, fields, startTime, options);
      writeConsole(
        emittedRecord.type === 'http_error' ? 'error' : 'info',
        buildInfoLogMessage(
          requestLike.method,
          emittedRecord.statusCode,
          path,
          emittedRecord.responseTime
        ),
        emittedRecord
      );

      if (forward) {
        const { method, statusCode, responseTime, stack, error } = emittedRecord;
        forward(emittedRecord.type === 'http_error' ? 'error' : 'info',
          buildInfoLogMessage(method, statusCode, path, responseTime),
          { ...fields, method, path, statusCode, responseTime, stack, error },
          captureLogSource(logger.emit));
      }
      return emittedRecord;
    },

    debug(message, ...args) {
      emitScopedLog('debug', requestLike, path, fields, message, args, forward, logger.debug);
    },

    info(message, ...args) {
      emitScopedLog('info', requestLike, path, fields, message, args, forward, logger.info);
    },

    warn(message, ...args) {
      emitScopedLog('warn', requestLike, path, fields, message, args, forward, logger.warn);
    },

    warning(message, ...args) {
      emitScopedLog('warning', requestLike, path, fields, message, args, forward, logger.warning);
    },

    error(message, ...args) {
      emitScopedLog('error', requestLike, path, fields, message, args, forward, logger.error);
    },

    success(message, ...args) {
      emitScopedLog('success', requestLike, path, fields, message, args, forward, logger.success);
    },

    critical(message, ...args) {
      emitScopedLog('critical', requestLike, path, fields, message, args, forward, logger.critical);
    },

    table(message, data) {
      emitScopedLog('table', requestLike, path, fields, message, [data], forward, logger.table);

      if (typeof console !== 'undefined' && typeof console.table === 'function' && data !== undefined) {
        console.table(sanitizeLogValue(data, workersLoggerState.redact ?? resolveRedactionConfig()));
      }
    },

    createStructuredLog(groupId, initial) {
      const structured = createStructuredLog(groupId, {
        initialFields: initial,
        resolveDefaultFields: () => ({
          method: requestLike.method,
          path,
          ...fields,
        }),
        write: (payload, message) => {
          forward?.(payload.level, message, payload, captureLogSource(structured.emit));
          const writeLevel = payload.level === 'warning' ? 'warning' : payload.level;
          writeStructuredConsole(
            writeLevel === 'table'
              ? 'info'
              : (writeLevel as Exclude<WorkersLogLevel, 'warn'>),
            message,
            payload
          );
        },
        redact: workersLoggerState.redact ?? resolveRedactionConfig(),
      });
      return structured;
    },
  };

  return logger;
}
