import { sanitizeNewRelicException } from '../../connectors/newrelic/attributes';
import { getRequestTelemetry } from '../../connectors/newrelic/request-runtime';
import { validOtelContext } from '../../connectors/newrelic/context';
import type { ResolvedServerLogger } from '../../types/frameworks/shared';
import type { NewRelicAttributes } from '../../types/core/config';
import type { RequestLike } from '../../types/frameworks/http';
import { getHeaderValue } from './http';

export interface RequestTelemetryLifecycle {
  context(): { context: import('@opentelemetry/api').Context; baseline: import('@opentelemetry/api').Context } | undefined;
  enter(): void;
  run<T>(callback: () => T): T;
  finish(status: number, route?: string, error?: unknown): void;
  response(response: Response, route?: string): Response;
}
const noop: RequestTelemetryLifecycle = { context: () => undefined, enter() {}, run: callback => callback(), finish() {}, response: response => response };
export function startRequestTelemetry(shared: Pick<ResolvedServerLogger<unknown>, 'resolvedConfig'>, request: RequestLike): RequestTelemetryLifecycle {
  const service = shared.resolvedConfig.connectors?.newrelic?.serviceName;
  if (!service) return noop;
  const runtime = getRequestTelemetry(service);
  if (!runtime) return noop;
  const { api } = runtime;
  let parent = api.context.active();
  const baseline = parent;
  const active = api.trace.getSpan(parent);
  const isServer = active && !active.spanContext().isRemote && ((active as unknown as { kind?: number }).kind === api.SpanKind.SERVER || (active as unknown as { kind?: number }).kind === undefined);
  if (!active && runtime.propagator) {
    parent = runtime.propagator.extract(parent, request, { keys: () => ['traceparent', 'tracestate'], get: (carrier, name) => getHeaderValue(carrier.headers, name) });
  } else if (!active) {
    const header = getHeaderValue(request.headers, 'traceparent');
    const match = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/i.exec(header ?? '');
    if (match) {
      const spanContext = { traceId: match[1]!, spanId: match[2]!, traceFlags: parseInt(match[3]!, 16), isRemote: true };
      if (validOtelContext(spanContext)) parent = api.trace.setSpanContext(parent, spanContext);
    }
  }
  const method = /^[A-Z]{1,20}$/.test(request.method.toUpperCase()) ? request.method.toUpperCase() : '_OTHER';
  const span = runtime.tracer ? (isServer ? active : runtime.tracer.startSpan(method, { kind: api.SpanKind.SERVER, attributes: { 'http.request.method': method } }, parent)) : undefined;
  const owned = Boolean(span && span !== active);
  const spanContext = span ? api.trace.setSpan(parent, span) : parent;
  const start = performance.now();
  let finished = false;
  let leaveContext: (() => void) | undefined;
  const finish = (status: number, route?: string, error?: unknown) => {
    if (finished) return;
    finished = true;
    request.signal?.removeEventListener('abort', onAbort);
    const attributes: NewRelicAttributes = { 'http.request.method': method, 'http.response.status_code': status, 'http.route': route ?? '_unmatched' };
    try {
      span?.setAttributes(attributes);
      if (error !== undefined || status >= 500 || status === 499) span?.setStatus({ code: api.SpanStatusCode.ERROR });
      if (error !== undefined) span?.recordException(sanitizeNewRelicException(error));
      runtime.requestCount?.add(1, attributes);
      runtime.requestDuration?.record((performance.now() - start) / 1000, attributes);
    } catch { console.warn('[Blyp] Request telemetry failed'); } finally { if (owned) span?.end(); leaveContext?.(); }
  };
  const onAbort = () => finish(499);
  request.signal?.addEventListener('abort', onAbort, { once: true });
  if (request.signal?.aborted) onAbort();
  return {
    context: () => finished ? undefined : { context: spanContext, baseline },
    enter: () => { if (finished || leaveContext) return; const leave = runtime.enterContext?.(spanContext); if (typeof leave === 'function') leaveContext = leave; },
    run: callback => api.context.with(spanContext, callback), finish,
    response(response, route) {
      if (!response.body) { finish(response.status, route); return response; }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const result = await reader.read();
            if (result.done) { finish(response.status, route); controller.close(); reader.releaseLock(); }
            else controller.enqueue(result.value);
          } catch (error) { finish(500, route, error); controller.error(error); }
        },
        async cancel(reason) { finish(499, route, reason); try { await reader.cancel(reason); } finally { reader.releaseLock(); } },
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  };
}
export async function withRequestTelemetry<T>(shared: Pick<ResolvedServerLogger<unknown>, 'resolvedConfig'>, request: RequestLike, callback: () => Promise<T>, resolveRoute: () => string | undefined = () => undefined): Promise<T> {
  const lifecycle = startRequestTelemetry(shared, request);
  if (lifecycle === noop) return callback();
  return lifecycle.run(async () => {
    try {
      const value = await callback();
      if (value instanceof Response) return lifecycle.response(value, resolveRoute()) as T;
      lifecycle.finish(200, resolveRoute());
      return value;
    } catch (error) { lifecycle.finish(500, resolveRoute(), error); throw error; }
  });
}
