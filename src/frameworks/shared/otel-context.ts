import { loadOptionalModule } from '../../core/optional-module';
import type { LogRecord } from '../../types/core/file-logger';

import { validOtelContext } from '../../connectors/newrelic/context';
// Installation changes require an application restart. Cache missing peers as well as loads.
let api: typeof import('@opentelemetry/api') | null | undefined;
export function getOtelApi() {
  if (api === undefined) {
    try { api = loadOptionalModule<typeof import('@opentelemetry/api')>('otel-api', ['@opentelemetry/api'], '@opentelemetry/api'); }
    catch { api = null; }
  }
  return api;
}

export function captureOtelContext(): LogRecord['otelContext'] {
  const api = getOtelApi();
  if (!api) return undefined;
  try {
    const context = api.trace.getActiveSpan()?.spanContext();
    if (validOtelContext(context)) return { traceId: context.traceId, spanId: context.spanId, traceFlags: context.traceFlags };
  } catch {}
  return undefined;
}
