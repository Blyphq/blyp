import { getOtelApi } from './otel-context';
import { createRandomId } from '../../shared/client-log';
import {
  getActiveRequestTraceId as getRequestContextTraceId,
  setActiveRequestTraceId as setRequestContextTraceId,
} from './request-context';

export const BLYP_TRACE_HEADER = 'x-blyp-trace-id';
export const BLYP_TRACE_PREFIX = 'trace_';

export function createRequestTraceId(): string {
  try {
    const api = getOtelApi();
    const active = api?.trace.getActiveSpan()?.spanContext();
    if (active && api?.isSpanContextValid(active)) return active.traceId;
  } catch {}
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    // The first twelve hex digits span the first two groups of a UUID.
    const id = globalThis.crypto.randomUUID();
    return BLYP_TRACE_PREFIX + id.slice(0, 8) + id.slice(9, 13);
  }
  return `${BLYP_TRACE_PREFIX}${createRandomId().replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 12)}`;
}

export function setActiveRequestTraceId(traceId: string | undefined): void {
  setRequestContextTraceId(traceId);
}

export function getActiveRequestTraceId(): string | undefined {
  return getRequestContextTraceId();
}

export function withTraceResponseHeader(response: Response, traceId: string): Response {
  const headers = new Headers(response.headers);
  headers.set(BLYP_TRACE_HEADER, traceId);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
