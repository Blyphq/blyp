import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import * as api from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, mergeBlypConfig, resetConfigCache } from '../src/core/config';
import { createNewRelicLogger, createStructuredNewRelicLogger } from '../src/connectors/newrelic';
import { createNewRelicHttpClient } from '../src/connectors/newrelic/http';
import { initializeNewRelicTelemetry } from '../src/connectors/newrelic/telemetry';
import { NewRelicDeliveryError } from '../src/connectors/newrelic/http-transport';
import { ConnectorDeliveryManager } from '../src/connectors/delivery/manager';
import { resetOTLPTestHooks, setOTLPTestHooks } from '../src/connectors/otlp/sender';
import { createStandaloneLogger } from '../src/frameworks/standalone';
import { resolveConvexOtlpTargets } from '../src/frameworks/convex/config';
import { sendOtlpLog } from '../src/frameworks/convex/otlp';
import { startRequestTelemetry, withRequestTelemetry } from '../src/frameworks/shared/request-telemetry';
import { captureOtelContext } from '../src/frameworks/shared/otel-context';
import type { OTLPNormalizedRecord } from '../src/types/connectors/otlp';

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean();
  resetOTLPTestHooks(); resetConfigCache(); api.trace.disable(); api.context.disable();
});
function telemetrySetup() {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register(); cleanup.push(() => provider.shutdown());
  const telemetry = initializeNewRelicTelemetry({ serviceName: 'review-tests', telemetry: { traces: true, requestTracing: true, providerMode: 'external' }, tracerProvider: provider });
  cleanup.push(() => telemetry.shutdown());
  const shared = { resolvedConfig: { connectors: { newrelic: { serviceName: 'review-tests' } } } } as any;
  return { exporter, provider, telemetry, shared };
}
function queueConfig() {
  const directory = mkdtempSync(join(tmpdir(), 'blyp-review-regression-'));
  cleanup.push(() => rmSync(directory, { force: true, recursive: true }));
  return { enabled: true, durableQueuePath: join(directory, 'queue.sqlite'), pollIntervalMs: 1, retry: { maxAttempts: 1 } };
}

describe('New Relic review regressions', () => {
  it('preserves custom Convex redaction on resources and filter input/output', async () => {
    const targets = resolveConvexOtlpTargets({ redact: { keys: ['customerEmail'] }, connectors: { newrelic: {
      enabled: true, licenseKey: 'key', resourceAttributes: { customerEmail: 'resource-private', team: 'billing' },
      logs: { transport: 'log-api', filter(record) {
        expect((record as any).customerEmail).toBe('[REDACTED]');
        return { ...record, customerEmail: 'filter-private' };
      } },
    } } });
    await sendOtlpLog({ timestamp: new Date().toISOString(), level: 'info', message: 'safe', serviceName: 'convex',
      attributes: { 'blyp.payload': JSON.stringify({ customerEmail: 'input-private' }) } },
    { enabled: true, serviceName: 'convex', headers: {}, targets }, async body => {
      expect(body).not.toContain('private');
      const log = JSON.parse(body)[0].logs[0];
      expect(log.attributes.customerEmail).toBe('[REDACTED]');
      expect(log.attributes.team).toBe('billing');
      expect(JSON.parse(log.attributes['blyp.payload']).customerEmail).toBe('[REDACTED]');
      return { ok: true };
    });
  });

  it('switches generated Log API endpoints back to regional OTLP without replacing custom endpoints', () => {
    for (const region of ['us', 'eu', 'jp'] as const) {
      const base = mergeBlypConfig(DEFAULT_CONFIG, { connectors: { newrelic: { enabled: true, licenseKey: 'key', region, logs: { transport: 'log-api' } } } });
      const next = mergeBlypConfig(base, { connectors: { newrelic: { logs: { transport: 'otlp' } } } });
      expect(next.connectors.newrelic!.endpoint).toContain('/v1/logs');
      expect(next.connectors.newrelic!.endpoint).not.toContain('log-api');
    }
    const base = mergeBlypConfig(DEFAULT_CONFIG, { connectors: { newrelic: { logs: { transport: 'log-api', endpoint: 'https://custom.test/ingest' } } } });
    expect(mergeBlypConfig(base, { connectors: { newrelic: { region: 'eu', logs: { transport: 'otlp' } } } }).connectors.newrelic!.endpoint).toBe('https://custom.test/ingest');
  });

  it('accepts rounded decimal summaries while rejecting inconsistent bounds', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response(null) }); cleanup.push(() => server.stop(true));
    const client = createNewRelicHttpClient({ enabled: true, licenseKey: 'key' }, { metricsEndpoint: `http://localhost:${server.port}` }); cleanup.push(() => client.shutdown());
    client.recordMetric({ type: 'summary', name: 'latency', value: { count: 3, sum: 0.3, min: 0.1, max: 0.1 }, intervalMs: 1000 });
    expect(() => client.recordMetric({ type: 'summary', name: 'latency', value: { count: 3, sum: 0.29, min: 0.1, max: 0.1 }, intervalMs: 1000 })).toThrow();
    expect(() => client.recordMetric({ type: 'summary', name: 'latency', value: { count: 2, sum: 1, min: 1e308, max: 1e308 }, intervalMs: 1000 })).toThrow();
    expect((await client.flush()).status).toBe('delivered');
  });

  it('reports the first automatic queued failure and closes the worker on failed shutdown', async () => {
    let transportClosed = false;
    setOTLPTestHooks({ createTransport: () => ({ emit() { throw new NewRelicDeliveryError(401); }, async flush() {}, async shutdown() { transportClosed = true; } }) });
    const close = spyOn(ConnectorDeliveryManager.prototype, 'shutdown'); cleanup.push(() => close.mockRestore());
    const logger = createStandaloneLogger({ level: 'silent', pretty: false, file: { enabled: false }, clientLogging: { enabled: false },
      connectors: { newrelic: { enabled: true, licenseKey: 'key' }, delivery: queueConfig() } });
    cleanup.push(() => logger.shutdown());
    logger.info('rejected');
    expect((await logger.flush())!.status).toBe('failed');
    const shutdown = logger.shutdown(); expect(logger.child({ context: 'child' }).shutdown()).toBe(shutdown);
    expect((await shutdown)!.status).toBe('failed');
    expect(close).toHaveBeenCalledTimes(1); expect(transportClosed).toBe(true);
    expect(logger.shutdown()).toBe(shutdown);
    // The source loader and published entrypoint must expose the same module
    // shape when automatic logging is initialized before the root factory.
    const { createNewRelicLogger: createRootLogger } = await import('../src/index');
    const manual = createRootLogger({ connectors: { newrelic: { enabled: true, licenseKey: 'key' } } });
    expect((await manual.shutdown()).status).toBe('delivered');
  });

  it('allocates standalone structured queues lazily and closes them automatically after emit', async () => {
    let transports = 0; let closed = 0;
    setOTLPTestHooks({ createTransport: () => { transports++; return { emit() {}, async flush() {}, async shutdown() { closed++; } }; } });
    const close = spyOn(ConnectorDeliveryManager.prototype, 'shutdown'); cleanup.push(() => close.mockRestore());
    const config = { connectors: { newrelic: { enabled: true, licenseKey: 'key' }, delivery: queueConfig() } };
    const unused = createStructuredNewRelicLogger('unused', {}, config);
    expect(transports).toBe(0); expect((await unused.shutdown()).status).toBe('delivered');
    const logs = Array.from({ length: 3 }, (_, index) => createStructuredNewRelicLogger('operation', { index }, config).set({ safe: true }));
    logs.forEach(log => log.emit());
    expect((await Promise.all(logs.map(log => log.flush()))).every(result => result.status === 'delivered')).toBe(true);
    expect(transports).toBe(3); expect(closed).toBe(3); expect(close).toHaveBeenCalledTimes(3);
  });

  it('protects reserved linking fields against structured input and filter overrides but keeps APM snapshots', async () => {
    const records: OTLPNormalizedRecord[] = [];
    setOTLPTestHooks({ createTransport: () => ({ emit(record) { records.push(record); }, async flush() {} }) });
    const untrusted = { 'entity.guid': 'spoofed', 'trace.id': 'a'.repeat(32), arbitrary: 'spoofed' };
    const first = createNewRelicLogger({ connectors: { newrelic: { enabled: true, licenseKey: 'key', logs: { filter: record => ({ ...record, linkingMetadata: untrusted }) } } } });
    first.createStructuredLog('input', { linkingMetadata: untrusted }).emit();
    expect(records[0]!.attributes['entity.guid']).toBeUndefined(); expect(records[0]!.attributes['trace.id']).toBeUndefined();
    expect(records[0]!.attributes.arbitrary).toBeUndefined(); await first.shutdown();
    let entity = 'original';
    const second = createNewRelicLogger({ connectors: { newrelic: { enabled: true, licenseKey: 'key', getLinkingMetadata: () => ({ 'entity.guid': entity, arbitrary: 'discard' }),
      logs: { filter: record => ({ ...record, linkingMetadata: untrusted }) } }, delivery: queueConfig() } }); cleanup.push(() => second.shutdown());
    second.info('snapshot'); entity = 'later';
    expect((await second.flush()).status).toBe('delivered');
    expect(records[1]!.attributes['entity.guid']).toBe('original'); expect(records[1]!.attributes.arbitrary).toBeUndefined();
  });

  it('isolates overlapping hook requests that inherit the same root scope', async () => {
    const { shared, exporter } = telemetrySetup();
    let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
    let resume!: () => void; const gate = new Promise<void>(resolve => { resume = resolve; });
    const ids = await api.context.with(api.ROOT_CONTEXT, () => Promise.all([
      (async () => { await Promise.resolve(); const life = startRequestTelemetry(shared, new Request('http://test/first')); life.enter(); started();
        const id = captureOtelContext()!.spanId; await gate; expect(captureOtelContext()!.spanId).toBe(id); life.finish(200); return id; })(),
      (async () => { await ready; const life = startRequestTelemetry(shared, new Request('http://test/second')); life.enter();
        const id = captureOtelContext()!.spanId; resume(); await Promise.resolve(); expect(captureOtelContext()!.spanId).toBe(id); life.finish(200); return id; })(),
    ]));
    expect(ids[0]).not.toBe(ids[1]); expect(exporter.getFinishedSpans()).toHaveLength(2); expect(captureOtelContext()).toBeUndefined();
  });

  it('creates a local server span beneath an already-extracted remote parent', () => {
    const { shared, exporter } = telemetrySetup();
    const remote = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1, isRemote: true };
    api.context.with(api.trace.setSpanContext(api.ROOT_CONTEXT, remote), () => {
      const life = startRequestTelemetry(shared, new Request('http://test/'));
      life.run(() => { expect(captureOtelContext()!.traceId).toBe(remote.traceId); expect(captureOtelContext()!.spanId).not.toBe(remote.spanId); });
      life.finish(200);
    });
    expect(exporter.getFinishedSpans()).toHaveLength(1); expect(exporter.getFinishedSpans()[0]!.parentSpanContext).toMatchObject(remote);
  });

  it('finishes pending and already-aborted requests once and detaches the abort listener', async () => {
    const { shared, exporter } = telemetrySetup();
    const controller = new AbortController(); const request = new Request('http://test/', { signal: controller.signal });
    const remove = spyOn(request.signal, 'removeEventListener'); cleanup.push(() => remove.mockRestore());
    let resume!: () => void; const gate = new Promise<void>(resolve => { resume = resolve; });
    const response = withRequestTelemetry(shared, request, async () => { await gate; return new Response('ok'); });
    controller.abort(); expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(exporter.getFinishedSpans()[0]!.attributes['http.response.status_code']).toBe(499); expect(remove).toHaveBeenCalledTimes(1);
    resume(); await (await response).text(); expect(exporter.getFinishedSpans()).toHaveLength(1);
    const aborted = startRequestTelemetry(shared, request); aborted.finish(200);
    expect(exporter.getFinishedSpans()).toHaveLength(2); expect(exporter.getFinishedSpans()[1]!.attributes['http.response.status_code']).toBe(499);
  });
});
