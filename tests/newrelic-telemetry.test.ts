import { afterEach, describe, expect, it } from 'bun:test';
import { context, trace, metrics, SpanKind, ROOT_CONTEXT } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { initializeNewRelicTelemetry } from '../src/connectors/newrelic/telemetry';
import { captureOtelContext } from '../src/frameworks/shared/otel-context';
import { buildRecord } from '../src/core/log-record';
import { startRequestTelemetry, withRequestTelemetry } from '../src/frameworks/shared/request-telemetry';
import { registerRequestTelemetry } from '../src/connectors/newrelic/request-runtime';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import * as api from '@opentelemetry/api';
import { createNewRelicLogger } from '../src/connectors/newrelic';
const { opentelemetry } = require('@opentelemetry/otlp-transformer/build/src/generated/root');
import { gunzipSync } from 'fflate';

const cleanup: (() => void | Promise<unknown>)[] = [];
afterEach(async () => { for (const clean of cleanup.splice(0).reverse()) await clean(); trace.disable(); context.disable(); metrics.disable(); });
function external() {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register(); cleanup.push(() => provider.shutdown());
  return { provider, exporter };
}

describe('New Relic SDK telemetry', () => {
  it('preserves sync/async callback values and errors and snapshots active context on records', async () => {
    const { provider, exporter } = external();
    const telemetry = initializeNewRelicTelemetry({ serviceName: 'external', telemetry: { traces: true, providerMode: 'external' }, tracerProvider: provider });
    cleanup.push(() => telemetry.shutdown());
    let saved: ReturnType<typeof buildRecord> | undefined;
    expect(telemetry.withSpan('sync', () => 42)).toBe(42);
    expect(await telemetry.withSpan('async', async () => { await Promise.resolve(); saved = buildRecord('info', 'snapshot', [], {}); return 'value'; })).toBe('value');
    const error = new Error('original');
    try { telemetry.withSpan('failure', () => { throw error; }); throw new Error('expected error'); } catch (caught) { expect(caught).toBe(error); }
    await expect(telemetry.withSpan('rejection', async () => { throw error; })).rejects.toBe(error);
    expect(saved?.otelContext?.traceId).toHaveLength(32); expect(captureOtelContext()).toBeUndefined();
    expect(exporter.getFinishedSpans()).toHaveLength(4);
    expect(exporter.getFinishedSpans().find(span => span.name === 'failure')!.events[0]!.attributes!['exception.message']).toBe('original');
    await telemetry.shutdown();
    provider.getTracer('app').startSpan('still-open').end(); expect(exporter.getFinishedSpans()).toHaveLength(5);
  });
  it('refuses an existing global provider and preserves the application provider', () => {
    const { provider } = external();
    expect(() => initializeNewRelicTelemetry({ enabled: true, licenseKey: 'key', telemetry: { traces: true } })).toThrow('already registered');
    expect((trace.getTracerProvider() as unknown as { getDelegate(): unknown }).getDelegate()).toBe(provider);
    expect(() => initializeNewRelicTelemetry({ telemetry: { traces: true, providerMode: 'external' } })).toThrow('requires providers');
  });
  it('uses owned protobuf exporters and reports HTTP acceptance, then unregisters owned providers', async () => {
    const requests: { path: string; encoding: string | null; type: string | null; body: Uint8Array }[] = [];
    const server = Bun.serve({ port: 0, async fetch(request) {
      requests.push({ path: new URL(request.url).pathname, encoding: request.headers.get('content-encoding'), type: request.headers.get('content-type'), body: new Uint8Array(await request.arrayBuffer()) });
      return new Response(null, { status: 200 });
    } }); cleanup.push(() => server.stop(true));
    const endpoint = `http://localhost:${server.port}`;
    const telemetry = initializeNewRelicTelemetry({ enabled: true, licenseKey: 'ingest', serviceName: 'owned', telemetry: { traces: true, metrics: true, sampleRate: 1, tracesEndpoint: `${endpoint}/traces`, metricsEndpoint: `${endpoint}/metrics` } });
    cleanup.push(() => telemetry.shutdown());
    telemetry.withSpan('operation', () => { expect(captureOtelContext()).toBeDefined(); });
    telemetry.counter('requests').add(2, { route: '/checkout' }); telemetry.histogram('latency', { unit: 's' }).record(0.2); telemetry.gauge('queue').record(3);
    expect(() => telemetry.counter('requests').add(NaN)).toThrow();
    expect((await telemetry.flush()).status).toBe('delivered');
    expect(requests.map(request => request.path).sort()).toEqual(['/metrics', '/traces']);
    expect(requests.every(request => request.type === 'application/x-protobuf' && request.encoding === 'gzip')).toBe(true);
    const promise = telemetry.shutdown(); expect(telemetry.shutdown()).toBe(promise); await promise;
    expect(telemetry.getStatus().closed).toBe(true); expect(() => telemetry.withSpan('closed', () => 0)).toThrow();
    expect(trace.getSpan(ROOT_CONTEXT)).toBeUndefined();
  });
  it('reports HTTP 200 protobuf partial rejections independently for traces and metrics', async () => {
    const calls: string[] = [];
    const server = Bun.serve({ port: 0, async fetch(request) {
      await request.arrayBuffer();
      const path = new URL(request.url).pathname;
      calls.push(path);
      const response = path === '/traces'
        ? opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse.encode({ partialSuccess: { rejectedSpans: 1, errorMessage: 'private-collector-diagnostic' } }).finish()
        : opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceResponse.encode({ partialSuccess: { rejectedDataPoints: 1, errorMessage: 'private-collector-diagnostic' } }).finish();
      return new Response(response, { headers: { 'content-type': 'application/x-protobuf' } });
    } }); cleanup.push(() => server.stop(true));
    const endpoint = `http://localhost:${server.port}`;
    const telemetry = initializeNewRelicTelemetry({ enabled: true, licenseKey: 'key', telemetry: { traces: true, metrics: true, sampleRate: 1, tracesEndpoint: `${endpoint}/traces`, metricsEndpoint: `${endpoint}/metrics` } });
    cleanup.push(() => telemetry.shutdown());
    telemetry.withSpan('rejected', () => {}); telemetry.counter('rejected.points').add(1);
    const result = await telemetry.flush();
    expect(result.status).toBe('failed');
    expect(result.destinations.traces!.status).toBe('failed');
    expect(result.destinations.metrics!.status).toBe('failed');
    expect(telemetry.getStatus().rejectedRecords).toEqual({ traces: 1, metrics: 1 });
    expect(telemetry.getStatus().failuresBySignal).toEqual({ traces: 1, metrics: 1 });
    expect(calls.sort()).toEqual(['/metrics', '/traces']);
    expect(JSON.stringify(result)).not.toContain('private-collector-diagnostic');
  });
  it('exports protobuf logs with native span IDs and original timestamps', async () => {
    const { provider } = external();
    let bytes: Uint8Array | undefined;
    const server = Bun.serve({ port: 0, async fetch(request) {
      expect(request.headers.get('content-type')).toBe('application/x-protobuf');
      bytes = gunzipSync(new Uint8Array(await request.arrayBuffer()));
      return new Response(null);
    } }); cleanup.push(() => server.stop(true));
    let traceId: string | undefined;
    const logger = createNewRelicLogger({ connectors: { newrelic: { enabled: true, licenseKey: 'key', logs: { protocol: 'http/protobuf', endpoint: `http://localhost:${server.port}` } } } }); cleanup.push(() => logger.shutdown());
    provider.getTracer('test').startActiveSpan('operation', span => { traceId = span.spanContext().traceId; logger.info('proto'); span.end(); });
    expect((await logger.flush()).status).toBe('delivered'); expect(bytes!.length).toBeGreaterThan(0);
    const decoded = opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest.decode(bytes!);
    const record = decoded.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
    expect(Buffer.from(record.traceId!).toString('hex')).toBe(traceId!);
    expect(record.body!.stringValue).toBe('proto');
    expect(Number(record.timeUnixNano) / 1_000_000).toBeGreaterThan(Date.now() - 5000);
  });
});

describe('Request telemetry lifecycle', () => {
  function setup() {
    const { provider, exporter } = external();
    const counts: any[] = []; const durations: any[] = [];
    cleanup.push(registerRequestTelemetry({ api, serviceName: 'requests', tracer: provider.getTracer('test'), requestCount: { add(value, attrs) { counts.push({ value, attrs }); } }, requestDuration: { record(value, attrs) { durations.push({ value, attrs }); } } }));
    const shared = { resolvedConfig: { connectors: { newrelic: { serviceName: 'requests' } } } } as any;
    return { provider, exporter, shared, counts, durations };
  }
  it('extracts valid W3C context and finishes once with low-cardinality dimensions', () => {
    const { shared, exporter, counts, durations } = setup();
    const lifecycle = startRequestTelemetry(shared, new Request('https://example.test/users/secret?email=x', { headers: { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` } }));
    lifecycle.run(() => expect(captureOtelContext()?.traceId).toBe('a'.repeat(32)));
    lifecycle.finish(200, '/users/:id'); lifecycle.finish(500, '/ignored');
    expect(exporter.getFinishedSpans()).toHaveLength(1); expect(counts).toHaveLength(1);
    expect(counts[0].attrs).toEqual({ 'http.request.method': 'GET', 'http.response.status_code': 200, 'http.route': '/users/:id' });
    expect(durations[0].value).toBeGreaterThanOrEqual(0); expect(JSON.stringify(counts)).not.toContain('secret');
  });
  it('isolates concurrent contexts and reuses application server spans without ending them', async () => {
    const { shared, provider, exporter } = setup();
    const first = startRequestTelemetry(shared, new Request('https://test/one'));
    const second = startRequestTelemetry(shared, new Request('https://test/two'));
    const ids = await Promise.all([first, second].map(lifecycle => lifecycle.run(async () => { const id = captureOtelContext()!.traceId; await Promise.resolve(); expect(captureOtelContext()!.traceId).toBe(id); lifecycle.finish(200); return id; })));
    expect(ids[0]).not.toBe(ids[1]);
    provider.getTracer('app').startActiveSpan('application-server', { kind: SpanKind.SERVER }, span => {
      const existing = startRequestTelemetry(shared, new Request('https://test'));
      existing.run(() => expect(captureOtelContext()?.spanId).toBe(span.spanContext().spanId)); existing.finish(200);
      expect(exporter.getFinishedSpans()).toHaveLength(2); span.end();
    });
    expect(exporter.getFinishedSpans()).toHaveLength(3);
  });
  it('finishes streamed bodies at EOF or cancellation and preserves thrown errors', async () => {
    const { shared, exporter } = setup();
    const response = await withRequestTelemetry(shared, new Request('https://test'), async () => new Response('stream'));
    expect(exporter.getFinishedSpans()).toHaveLength(0); expect(await response.text()).toBe('stream'); expect(exporter.getFinishedSpans()).toHaveLength(1);
    const cancelled = await withRequestTelemetry(shared, new Request('https://test'), async () => new Response(new ReadableStream({ pull() {} })));
    await cancelled.body!.cancel('abort'); expect(exporter.getFinishedSpans()[1]!.attributes['http.response.status_code']).toBe(499);
    const error = new Error('handler failed'); await expect(withRequestTelemetry(shared, new Request('https://test'), async () => { throw error; })).rejects.toBe(error);
    expect(exporter.getFinishedSpans()[2]!.status.code).toBe(2);
  });
  it('ignores malformed W3C headers and never converts synthetic IDs into native context', () => {
    const { shared, exporter } = setup();
    const lifecycle = startRequestTelemetry(shared, new Request('https://test', { headers: { traceparent: '00-trace_fake-0-01' } }));
    lifecycle.run(() => expect(captureOtelContext()?.traceId).toHaveLength(32)); lifecycle.finish(200);
    expect(exporter.getFinishedSpans()[0]!.parentSpanContext).toBeUndefined();
  });
});

describe('SDK batch size limits', () => {
  it('partitions large span batches by encoded protobuf bytes and preserves every span', async () => {
    const { partitionSpans } = await import('../src/connectors/newrelic/sdk-batches');
    const { ProtobufTraceSerializer } = await import('@opentelemetry/otlp-transformer');
    const { provider, exporter } = external();
    for (let index = 0; index < 4; index++) {
      const span = provider.getTracer('batch').startSpan(`span-${index}`);
      span.setAttributes(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`field-${i}`, 'x'.repeat(4000)])));
      span.end();
    }
    const spans = exporter.getFinishedSpans();
    const batches = partitionSpans(spans, ProtobufTraceSerializer.serializeRequest);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().map(span => span.name)).toEqual(spans.map(span => span.name));
    expect(batches.every(batch => ProtobufTraceSerializer.serializeRequest(batch)!.byteLength < 1_000_000)).toBe(true);
  });
});
