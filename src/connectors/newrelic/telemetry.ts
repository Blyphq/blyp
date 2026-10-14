import { acquireRequestContextBridge } from './request-context-bridge';
import { sendNewRelicHttp, NewRelicDeliveryError } from './http-transport';
import { partitionSpans, partitionMetrics } from './sdk-batches';
import type { TracerProvider, MeterProvider, SpanOptions, Span } from '@opentelemetry/api';
import type { NewRelicAttributes, NewRelicConnectorConfig, ConnectorDeliveryConfig } from '../../types/core/config';
import { loadOptionalModule } from '../../core/optional-module';
import { resolveConfig } from '../../core/config';
import { ConnectorDeliveryManager } from '../delivery/manager';
import { boundedFlush, type FlushOptions, type ConnectorFlushResult, type TelemetryFlushResult } from '../flush';
import { NEW_RELIC_ENDPOINTS, resolveNewRelicConnector } from './config';
import { createNewRelicHttpClient } from './http';
import { primitiveAttributes, limitNewRelicAttributes, sanitizeNewRelicException } from './attributes';
import { registerRequestTelemetry, getRequestTelemetry, type RequestTelemetryRuntime } from './request-runtime';

export interface NewRelicTelemetryConfig extends NewRelicConnectorConfig {
  tracerProvider?: TracerProvider;
  meterProvider?: MeterProvider;
  delivery?: ConnectorDeliveryConfig;
  /** Independent endpoint for direct Metric API points, never an OTLP URL. */
  metricApiEndpoint?: string;
}
export interface NewRelicSpanOptions extends SpanOptions { attributes?: NewRelicAttributes }

export function initializeNewRelicTelemetry(config: NewRelicTelemetryConfig) {
  const resolved = resolveNewRelicConnector(config, 'blyp-app');
  const api = loadOptionalModule<typeof import('@opentelemetry/api')>('otel-api', ['@opentelemetry/api'], '@opentelemetry/api');
  const options = config.telemetry ?? {};
  const owned = (options.providerMode ?? 'owned') === 'owned';
  const sampleRate = options.sampleRate ?? 0.1;
  if (!Number.isFinite(sampleRate) || sampleRate < 0 || sampleRate > 1) throw new RangeError('sampleRate must be between 0 and 1');
  const interval = options.exportIntervalMs ?? 30_000;
  const timeout = options.timeoutMs ?? 5000;
  if (!Number.isFinite(interval) || interval <= 0 || !Number.isFinite(timeout) || timeout <= 0) throw new RangeError('Invalid New Relic export interval or timeout');
  if (options.requestTracing && !options.traces || options.requestMetrics && !options.metrics) throw new TypeError('Request telemetry requires its corresponding signal');
  if (owned && (options.traces && !resolved.capabilities.traces || options.metrics && !resolved.capabilities.metrics)) throw new Error('Enabled New Relic telemetry requires enabled ingest configuration and valid endpoints');
  if (!owned && (options.traces && !config.tracerProvider || options.metrics && !config.meterProvider)) throw new TypeError('External mode requires providers for enabled signals');
  const routes = NEW_RELIC_ENDPOINTS[resolved.region];
  if ((options.requestTracing || options.requestMetrics) && getRequestTelemetry(resolved.serviceName)) throw new Error('New Relic request telemetry is already initialized for this service');
  const http = createNewRelicHttpClient(config, { metricsEndpoint: config.metricApiEndpoint });
  const delivery = config.delivery?.enabled ? new ConnectorDeliveryManager(resolveConfig({ connectors: { delivery: config.delivery } }).connectors.delivery) : undefined;
  delivery?.bindTarget(http);
  let tracerProvider = config.tracerProvider;
  let meterProvider = config.meterProvider;
  let traceOwner: { forceFlush(): Promise<void>; shutdown(): Promise<void> } | undefined;
  let metricOwner: { forceFlush(): Promise<void>; shutdown(): Promise<void> } | undefined;
  let traceRegistered = false;
  let metricsRegistered = false;
  let manager: { disable(): unknown } | undefined;
  const exportFailures = { traces: 0, metrics: 0 };
  const rejectedRecords = { traces: 0, metrics: 0 };
  let closed = false;
  let shutdownPromise: Promise<TelemetryFlushResult> | undefined;
  const observe = <T extends { export: (...args: any[]) => void }>(exporter: T, signal: 'traces' | 'metrics', partition: (records: any) => any[], encode: (records: any) => Uint8Array | undefined, decode: (body: Uint8Array) => { partialSuccess?: { rejectedSpans?: unknown; rejectedDataPoints?: unknown } | null }, endpoint: string): T => {
    // SDK exporters treat HTTP 200 partialSuccess as success. Keep their metric
    // aggregation policies but own the HTTP exchange so its response is observable.
    exporter.export = ((records: unknown, callback: (result: { code: number; error?: Error }) => void) => {
      void (async () => {
        try {
          for (const batch of partition(records)) {
            const bytes = encode(batch);
            if (!bytes) throw new Error('Empty OTLP export');
            await sendNewRelicHttp(bytes, {
              endpoint, headers: resolved.headers, timeoutMs: timeout, contentType: 'application/x-protobuf',
              validateResponse(body) {
                if (!body.length) return;
                let partial: ReturnType<typeof decode>['partialSuccess'];
                try { partial = decode(body).partialSuccess; } catch { throw new NewRelicDeliveryError(200); }
                const rejected = Number(signal === 'traces' ? partial?.rejectedSpans ?? 0 : partial?.rejectedDataPoints ?? 0);
                if (!Number.isFinite(rejected) || rejected < 0) throw new NewRelicDeliveryError(200);
                if (rejected > 0) { rejectedRecords[signal] += rejected; throw new NewRelicDeliveryError(200); }
              },
            });
          }
          callback({ code: 0 });
        } catch { exportFailures[signal]++; callback({ code: 1, error: new Error('New Relic SDK export or payload validation failed') }); }
      })();
    }) as T['export'];
    return exporter;
  };
  const optional = <T>(name: string) => loadOptionalModule<T>(name, [name], name);
  try {
    if (owned && (options.traces || options.metrics)) {
      const { resourceFromAttributes } = optional<typeof import('@opentelemetry/resources')>('@opentelemetry/resources');
      const serializers = optional<typeof import('@opentelemetry/otlp-transformer')>('@opentelemetry/otlp-transformer');
      const resource = resourceFromAttributes(limitNewRelicAttributes({ 'service.name': resolved.serviceName, ...primitiveAttributes(resolved.resourceAttributes as NewRelicAttributes) }, 64) as NewRelicAttributes);
      if (options.traces) {
        const { NodeTracerProvider } = optional<typeof import('@opentelemetry/sdk-trace-node')>('@opentelemetry/sdk-trace-node');
        const { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } = optional<typeof import('@opentelemetry/sdk-trace-base')>('@opentelemetry/sdk-trace-base');
        const { OTLPTraceExporter } = optional<typeof import('@opentelemetry/exporter-trace-otlp-proto')>('@opentelemetry/exporter-trace-otlp-proto');
        const exporter = observe(new OTLPTraceExporter({ url: options.tracesEndpoint ?? `${routes.otlp}/v1/traces`, headers: resolved.headers, compression: 'gzip' as never, timeoutMillis: timeout }), 'traces', records => partitionSpans(records, serializers.ProtobufTraceSerializer.serializeRequest), serializers.ProtobufTraceSerializer.serializeRequest, serializers.ProtobufTraceSerializer.deserializeResponse, options.tracesEndpoint ?? `${routes.otlp}/v1/traces`);
        const provider = new NodeTracerProvider({ resource, sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(sampleRate) }), spanLimits: { attributeValueLengthLimit: 4095, attributeCountLimit: 128 }, spanProcessors: [new BatchSpanProcessor(exporter, { maxExportBatchSize: 100, exportTimeoutMillis: timeout })] });
        traceOwner = provider;
        if (!api.trace.setGlobalTracerProvider(provider)) throw new Error('An OpenTelemetry tracer provider is already registered; use external mode');
        traceRegistered = true; tracerProvider = provider;
        const { AsyncLocalStorageContextManager } = optional<typeof import('@opentelemetry/context-async-hooks')>('@opentelemetry/context-async-hooks');
        const contextManager = new AsyncLocalStorageContextManager().enable();
        if (api.context.setGlobalContextManager(contextManager)) manager = contextManager;
        else contextManager.disable();
      }
      if (options.metrics) {
        const { MeterProvider, PeriodicExportingMetricReader, AggregationTemporality, AggregationType, InstrumentType } = optional<typeof import('@opentelemetry/sdk-metrics')>('@opentelemetry/sdk-metrics');
        const { OTLPMetricExporter } = optional<typeof import('@opentelemetry/exporter-metrics-otlp-proto')>('@opentelemetry/exporter-metrics-otlp-proto');
        const exporter = observe(new OTLPMetricExporter({ url: options.metricsEndpoint ?? `${routes.otlp}/v1/metrics`, headers: resolved.headers, compression: 'gzip' as never, timeoutMillis: timeout, temporalityPreference: AggregationTemporality.DELTA }), 'metrics', records => partitionMetrics(records, serializers.ProtobufMetricsSerializer.serializeRequest), serializers.ProtobufMetricsSerializer.serializeRequest, serializers.ProtobufMetricsSerializer.deserializeResponse, options.metricsEndpoint ?? `${routes.otlp}/v1/metrics`);
        const provider = new MeterProvider({ resource, views: [{ instrumentType: InstrumentType.HISTOGRAM, aggregation: { type: AggregationType.EXPONENTIAL_HISTOGRAM } }], readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: Math.max(interval, timeout), exportTimeoutMillis: timeout })] });
        metricOwner = provider;
        if (!api.metrics.setGlobalMeterProvider(provider)) throw new Error('An OpenTelemetry meter provider is already registered; use external mode');
        metricsRegistered = true; meterProvider = provider;
      }
    }
  } catch (error) {
    if (traceRegistered) api.trace.disable();
    if (metricsRegistered) api.metrics.disable();
    if (manager) { api.context.disable(); manager.disable(); }
    void traceOwner?.shutdown().catch(() => {}); void metricOwner?.shutdown().catch(() => {}); void delivery?.shutdown().catch(() => {});
    throw error;
  }
  const tracer = options.traces ? tracerProvider!.getTracer('blyp.newrelic') : undefined;
  const meter = options.metrics ? meterProvider!.getMeter('blyp.newrelic') : undefined;
  const ensureOpen = () => { if (closed) throw new Error('New Relic telemetry is shut down'); };
  function withSpan<T>(name: string, callback: (span: Span | undefined) => T, spanOptions: NewRelicSpanOptions = {}): T {
    ensureOpen();
    if (!tracer) return callback(undefined);
    return tracer.startActiveSpan(name, { ...spanOptions, attributes: primitiveAttributes(spanOptions.attributes) }, span => {
      const finish = (error?: unknown) => {
        if (error !== undefined) { span.recordException(sanitizeNewRelicException(error)); span.setStatus({ code: api.SpanStatusCode.ERROR }); }
        span.end();
      };
      try {
        const result = callback(span);
        if (result && typeof (result as unknown as Promise<unknown>).then === 'function') return Promise.resolve(result).then(value => { finish(); return value; }, error => { finish(error); throw error; }) as T;
        finish(); return result;
      } catch (error) { finish(error); throw error; }
    });
  }
  const instruments = new Map<string, { options: string; instrument: unknown }>();
  function instrument<T>(kind: string, name: string, settings: { unit?: string; description?: string }, create: () => T): T {
    ensureOpen();
    if (!name || name.length >= 255) throw new TypeError('Invalid metric name');
    const key = `${kind}:${name}`; const signature = JSON.stringify(settings); const existing = instruments.get(key);
    if (existing && existing.options !== signature) throw new TypeError('Metric already exists with different options');
    if (existing) return existing.instrument as T;
    const value = create(); instruments.set(key, { options: signature, instrument: value }); return value;
  }
  const measurements = (value: number, attrs?: NewRelicAttributes) => { ensureOpen(); if (!Number.isFinite(value)) throw new TypeError('Metric value must be finite'); return primitiveAttributes(attrs); };
  const counter = (name: string, settings: { unit?: string; description?: string } = {}) => instrument('counter', name, settings, () => {
    const value = meter?.createCounter(name, settings);
    return { add(amount: number, attrs?: NewRelicAttributes) { if (amount < 0) throw new TypeError('Counter increments must be non-negative'); const attributes = measurements(amount, attrs); value?.add(amount, attributes); } };
  });
  const gauge = (name: string, settings: { unit?: string; description?: string } = {}) => instrument('gauge', name, settings, () => {
    const value = meter?.createGauge(name, settings);
    return { record(amount: number, attrs?: NewRelicAttributes) { const attributes = measurements(amount, attrs); value?.record(amount, attributes); } };
  });
  const histogram = (name: string, settings: { unit?: string; description?: string } = {}) => instrument('histogram', name, settings, () => {
    const value = meter?.createHistogram(name, settings);
    return { record(amount: number, attrs?: NewRelicAttributes) { const attributes = measurements(amount, attrs); value?.record(amount, attributes); } };
  });
  const contextBridge = options.requestTracing ? acquireRequestContextBridge(api) : undefined;
  const requestRuntime: RequestTelemetryRuntime = { api, propagator: options.requestTracing ? new (optional<typeof import('@opentelemetry/core')>('@opentelemetry/core').W3CTraceContextPropagator)() : undefined, enterContext: contextBridge?.enter, tracer: options.requestTracing ? tracer : undefined,
    requestCount: options.requestMetrics ? counter('blyp.http.server.requests') : undefined,
    requestDuration: options.requestMetrics ? histogram('blyp.http.server.duration', { unit: 's' }) : undefined,
    serviceName: resolved.serviceName,
  };
  const unregister = options.requestTracing || options.requestMetrics ? registerRequestTelemetry(requestRuntime) : () => {};
  async function flush(flushOptions: FlushOptions = {}): Promise<TelemetryFlushResult> {
    const work = {
      http: async () => { await delivery?.flush(); const result = await http.flush(flushOptions); if (result.status !== 'delivered') throw new Error('New Relic HTTP export failed'); },
      traces: async () => { await traceOwner?.forceFlush(); },
      metrics: async () => { await metricOwner?.forceFlush(); },
    };
    const destinations: Record<string, ConnectorFlushResult> = Object.fromEntries(await Promise.all(Object.entries(work).map(async ([name, run]) => [name, await boundedFlush(async () => { await run(); if ((name === 'traces' || name === 'metrics') && exportFailures[name]) throw new Error('New Relic SDK export failed'); }, flushOptions, () => http.getStatus().pending)])));
    const statuses = Object.values(destinations).map(value => value.status);
    return { status: statuses.includes('timed_out') ? 'timed_out' : statuses.includes('failed') ? 'failed' : 'delivered', destinations };
  }
  return {
    withSpan, counter, gauge, histogram,
    recordMetric: (...args: Parameters<typeof http.recordMetric>) => { ensureOpen(); http.recordMetric(...args); },
    recordEvent: (...args: Parameters<typeof http.recordEvent>) => { ensureOpen(); http.recordEvent(...args); },
    flush,
    shutdown(flushOptions: FlushOptions = {}) {
      if (shutdownPromise) return shutdownPromise;
      closed = true; unregister();
      contextBridge?.release();
      shutdownPromise = (async () => {
        const start = Date.now();
        const result = await flush(flushOptions);
        const remaining = { timeoutMs: Math.max(0, (flushOptions.timeoutMs ?? 5000) - (Date.now() - start)) };
        result.destinations.shutdown = await boundedFlush(async () => {
          await http.shutdown(remaining); await delivery?.shutdown(); await Promise.all([traceOwner?.shutdown(), metricOwner?.shutdown()]);
          if (traceRegistered && (api.trace.getTracerProvider() as unknown as { getDelegate?: () => unknown }).getDelegate?.() === tracerProvider) api.trace.disable();
          if (metricsRegistered && api.metrics.getMeterProvider() === meterProvider) api.metrics.disable();
          if (manager) { api.context.disable(); manager.disable(); }
        }, remaining);
        if (result.destinations.shutdown.status !== 'delivered') result.status = result.destinations.shutdown.status;
        return result;
      })();
      return shutdownPromise;
    },
    getStatus: () => ({ traces: Boolean(tracer), metrics: Boolean(meter), events: resolved.capabilities.events, http: http.getStatus(), providerMode: owned ? 'owned' as const : 'external' as const, externalLifecycleManagedByApplication: !owned, exportFailures: exportFailures.traces + exportFailures.metrics, failuresBySignal: { ...exportFailures }, rejectedRecords: { ...rejectedRecords }, closed }),
  };
}
