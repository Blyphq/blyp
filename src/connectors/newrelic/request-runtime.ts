import type { Tracer } from '@opentelemetry/api';
import type { NewRelicAttributes } from '../../types/core/config';
export interface RequestTelemetryRuntime {
  enterContext?: (context: import('@opentelemetry/api').Context) => void | (() => void);
  api: typeof import('@opentelemetry/api');
  tracer?: Tracer;
  propagator?: import('@opentelemetry/api').TextMapPropagator;
  requestCount?: { add(value: number, attributes: NewRelicAttributes): void };
  requestDuration?: { record(value: number, attributes: NewRelicAttributes): void };
  serviceName: string;
}
const key = Symbol.for('blyp.newrelic.request-runtimes');
const contextKey = Symbol.for('blyp.newrelic.request-context-resolvers');
type RequestContext = { context: import('@opentelemetry/api').Context; baseline: import('@opentelemetry/api').Context };
type RequestContextResolver = () => RequestContext | undefined;
function contextResolvers(): Set<RequestContextResolver> {
  const root = globalThis as typeof globalThis & { [contextKey]?: Set<RequestContextResolver> };
  return root[contextKey] ??= new Set();
}
/** Resolve hook-only frameworks through their own request-local storage. */
export function registerRequestContextResolver(resolve: RequestContextResolver): () => void {
  contextResolvers().add(resolve);
  return () => { contextResolvers().delete(resolve); };
}
export function resolveRequestTelemetryContext(): RequestContext | undefined {
  for (const resolve of contextResolvers()) { try { const value = resolve(); if (value) return value; } catch {} }
}
function runtimes(): Map<string, RequestTelemetryRuntime> {
  const root = globalThis as typeof globalThis & { [key]?: Map<string, RequestTelemetryRuntime> };
  return root[key] ??= new Map();
}
export function registerRequestTelemetry(runtime: RequestTelemetryRuntime): () => void {
  if (runtimes().has(runtime.serviceName)) throw new Error('New Relic request telemetry is already initialized for this service');
  runtimes().set(runtime.serviceName, runtime);
  return () => { if (runtimes().get(runtime.serviceName) === runtime) runtimes().delete(runtime.serviceName); };
}
export function getRequestTelemetry(serviceName: string): RequestTelemetryRuntime | undefined { return runtimes().get(serviceName); }
