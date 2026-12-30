import { captureLogSource } from '../shared/source-location';
import { captureOtelContext } from '../frameworks/shared/otel-context';
import type { LogRecord } from './file-logger';
import type { StructuredLogPayload } from './structured-log';
import { normalizeError } from '../shared/log-value';
import {
  resolveRedactionConfig,
  sanitizeLogMessage,
  sanitizeLogValue,
} from '../shared/redaction';
import {
  getActiveRequestAuthContext,
  getActiveRequestTraceId,
} from '../frameworks/shared/request-context';
import type { LogMethodName } from '../types/core/log-record';
import type { ResolvedRedactionConfig } from '../types/core/config';

export type { LogMethodName } from '../types/core/log-record';

const RECORD_LEVELS: Record<LogMethodName, string> = {
  success: 'success',
  critical: 'critical',
  warning: 'warning',
  info: 'info',
  debug: 'debug',
  error: 'error',
  warn: 'warning',
  table: 'table',
};

export function getCallerLocation() {
  const source = captureLogSource(getCallerLocation);
  return source ?? { file: null, line: null, function: undefined };
}

export const serializeMessage = sanitizeLogMessage;

export function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, '');
}

export function buildRecord(
  level: LogMethodName,
  message: unknown,
  args: unknown[],
  bindings: Record<string, unknown>,
  redaction: ResolvedRedactionConfig = resolveRedactionConfig(),
  captureCaller = true
): LogRecord {
  const { file, line, function: functionName } = captureCaller ? getCallerLocation() : {};
  const serializedMessage = serializeMessage(message, redaction);
  const record: LogRecord = {
    timestamp: new Date().toISOString(),
    level: RECORD_LEVELS[level],
    message: stripAnsi(serializedMessage),
  };
  const traceId = getActiveRequestTraceId();
  const auth = getActiveRequestAuthContext();

  if (message instanceof Error) {
    record.error = sanitizeLogValue(normalizeError(message), redaction);
  }

  if (file) {
    if (functionName) record.callerFunction = functionName;
    record.caller = line !== null ? `${file}:${line}` : file;
  }

  if (args.length === 1) {
    record.data = sanitizeLogValue(args[0], redaction);
  } else if (args.length > 1) {
    record.data = sanitizeLogValue(args, redaction);
  }

  if (Object.keys(bindings).length > 0) {
    record.bindings = sanitizeLogValue(bindings, redaction) as Record<string, unknown>;
  }

  if (traceId) {
    record.traceId = traceId;
  }

  if (auth) {
    record.auth = sanitizeLogValue(auth, redaction) as typeof auth;
  }

  const otelContext = captureOtelContext();
  if (otelContext) record.otelContext = otelContext;
  else delete record.otelContext;
  return record;
}

export function buildStructuredRecord(
  level: LogMethodName,
  message: string,
  payload: StructuredLogPayload,
  bindings: Record<string, unknown>,
  redaction: ResolvedRedactionConfig = resolveRedactionConfig()
): LogRecord {
  const { file, line, function: functionName } = getCallerLocation();
  const normalizedPayload = sanitizeLogValue(payload, redaction) as StructuredLogPayload;
  const traceId = getActiveRequestTraceId();
  const auth = getActiveRequestAuthContext();
  const record: LogRecord = {
    message: stripAnsi(serializeMessage(message, redaction)),
    ...normalizedPayload,
  };

  if (file) {
    if (functionName) record.callerFunction = functionName;
    record.caller = line !== null ? `${file}:${line}` : file;
  }

  if (Object.keys(bindings).length > 0) {
    record.bindings = sanitizeLogValue(bindings, redaction) as Record<string, unknown>;
  }

  if (traceId && record.traceId === undefined) {
    record.traceId = traceId;
  }

  if (auth) {
    record.auth = sanitizeLogValue(auth, redaction) as typeof auth;
  }

  record.level =
    typeof normalizedPayload.level === 'string' && normalizedPayload.level.length > 0
      ? normalizedPayload.level
      : RECORD_LEVELS[level];
  record.timestamp =
    typeof normalizedPayload.timestamp === 'string' && normalizedPayload.timestamp.length > 0
      ? normalizedPayload.timestamp
      : new Date().toISOString();

  const otelContext = captureOtelContext();
  if (otelContext) record.otelContext = otelContext;
  else delete record.otelContext;
  return record;
}

export function resolveStructuredWriteLevel(level: StructuredLogPayload['level']): LogMethodName {
  switch (level) {
    case 'debug':
      return 'debug';
    case 'warning':
      return 'warning';
    case 'warn':
      return 'warn';
    case 'error':
      return 'error';
    case 'success':
      return 'success';
    case 'critical':
      return 'critical';
    case 'table':
      return 'table';
    case 'info':
    default:
      return 'info';
  }
}
