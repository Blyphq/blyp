import type { LogRecord } from '../../types/core/file-logger';
export function validOtelContext(value: unknown): value is NonNullable<LogRecord['otelContext']> {
  if (!value || typeof value !== 'object') return false;
  const context = value as NonNullable<LogRecord['otelContext']>;
  return /^[a-f0-9]{32}$/i.test(context.traceId) && !/^0+$/.test(context.traceId) && /^[a-f0-9]{16}$/i.test(context.spanId) && !/^0+$/.test(context.spanId) && Number.isInteger(context.traceFlags) && context.traceFlags >= 0 && context.traceFlags <= 255;
}
