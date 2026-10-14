import { afterEach, describe, expect, it, mock } from 'bun:test';
import { gunzipSync, strFromU8 } from 'fflate';
import { resolveNewRelicConnector, newRelicConfigFromEnv } from '../src/connectors/newrelic/config';
import { createNewRelicHttpClient } from '../src/connectors/newrelic/http';
import { createNewRelicApiClient, NewRelicApiError } from '../src/connectors/newrelic/api';
import { limitNewRelicAttributes } from '../src/connectors/newrelic/attributes';
import { normalizeOTLPRecord } from '../src/connectors/otlp/sender';
import { DEFAULT_CONFIG, mergeBlypConfig } from '../src/core/config';
import { partitionNewRelicBatch } from '../src/connectors/newrelic/http-transport';
import { ConnectorDeliveryManager } from '../src/connectors/delivery/manager';
import { resolveConvexOtlpTargets } from '../src/frameworks/convex/config';
import { sendOtlpLog } from '../src/frameworks/convex/otlp';
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => { servers.splice(0).forEach(server => server.stop(true)); });
function server(handler: (request: Request, body: any) => Response | Promise<Response>) {
  const instance = Bun.serve({ port: 0, async fetch(request) {
    const text = request.headers.get('content-encoding') === 'gzip' ? strFromU8(gunzipSync(new Uint8Array(await request.arrayBuffer()))) : await request.text();
    return handler(request, text ? JSON.parse(text) : undefined);
  } });
  servers.push(instance); return `http://localhost:${instance.port}`;
}

describe('New Relic expanded configuration and logs', () => {
  it('resolves independent capabilities and regional endpoints without environment reads', () => {
    const logs = resolveNewRelicConnector({ enabled: true, licenseKey: ' ingest ', region: 'jp', events: { enabled: true } }, 'api');
    expect(logs.endpoint).toBe('https://otlp.jp.nr-data.net/v1/logs');
    expect(logs.capabilities).toEqual({ logs: true, events: false, traces: false, metrics: false });
    const full = resolveNewRelicConnector({ ...logs, accountId: '123', telemetry: { traces: true, metrics: true }, logs: { transport: 'log-api' } }, 'api');
    expect(full.accountId).toBe(123); expect(full.capabilities.events).toBe(true);
    expect(full.endpoint).toBe('https://log-api.jp.nr-data.net/log/v1');
    for (const id of ['abc', '1.5', '', 0, -1, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(() => resolveNewRelicConnector({ accountId: id }, 'api')).toThrow();
    expect(newRelicConfigFromEnv({ NEW_RELIC_ENABLED: 'true', NEW_RELIC_ACCOUNT_ID: '123', NEW_RELIC_LICENSE_KEY: 'key' })).toMatchObject({ enabled: true, accountId: '123', licenseKey: 'key' });
  });
  it('merges nested settings and retains custom log URLs across region changes', () => {
    const base = mergeBlypConfig(DEFAULT_CONFIG, { connectors: { newrelic: { enabled: true, licenseKey: 'key', logs: { endpoint: 'https://collector.test/logs', batchSize: 12 }, resourceAttributes: { team: 'billing' }, telemetry: { traces: true } } } });
    const next = mergeBlypConfig(base, { connectors: { newrelic: { region: 'eu', logs: { timeoutMs: 500 }, resourceAttributes: { owner: 'api' }, telemetry: { metrics: true } } } });
    expect(next.connectors.newrelic).toMatchObject({ endpoint: 'https://collector.test/logs', logs: { batchSize: 12, timeoutMs: 500 }, telemetry: { metrics: true, traces: true }, resourceAttributes: { team: 'billing', owner: 'api' } });
    expect(next.connectors.otlp.filter(target => target.name === 'newrelic')).toHaveLength(1);
  });
  it('preserves native correlation and original timestamp; synthetic IDs stay attributes', () => {
    const config = resolveNewRelicConnector({ enabled: true, licenseKey: 'key', environment: 'production', serviceVersion: 'v2' }, 'api');
    const timestamp = '2026-10-14T00:00:00.000Z';
    const native = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 };
    const record = normalizeOTLPRecord({ timestamp, level: 'error', message: 'failed', traceId: 'trace_test', otelContext: native, error: { name: 'TypeError', message: 'Oops', stack: 'frame' } }, config);
    expect(record).toMatchObject({ timestamp, spanContext: native, resourceAttributes: { 'deployment.environment.name': 'production', 'service.version': 'v2' }, attributes: { 'blyp.trace_id': 'trace_test', 'error.class': 'TypeError' } });
    expect(normalizeOTLPRecord({ timestamp, level: 'info', message: 'test', otelContext: { ...native, traceId: 'trace_fake' } }, config).spanContext).toBeUndefined();
  });
  it('redacts New Relic credential fields before serialization', () => {
    const fields = { licenseKey: 'ingest', userApiKey: 'user', androidAppToken: 'android', iosAppToken: 'ios', 'Api-Key': 'header', NEW_RELIC_LICENSE_KEY: 'env' };
    const record = normalizeOTLPRecord({ timestamp: new Date().toISOString(), level: 'info', message: 'config', data: fields }, resolveNewRelicConnector({ enabled: true, licenseKey: 'key' }, 'api'));
    const payload = String(record.attributes['blyp.payload']);
    expect(payload).not.toContain('ingest');
    expect(JSON.parse(payload).data).toEqual(Object.fromEntries(Object.keys(fields).map(key => [key, '[REDACTED]'])));
  });

  it('redacts and truncates attributes and partitions by actual UTF-8 bytes', () => {
    const attrs = limitNewRelicAttributes({ password: 'secret', payload: 'x'.repeat(5000) });
    expect(attrs.password).toBe('[REDACTED]'); expect((attrs.payload as string).length).toBe(4095); expect(attrs['blyp.truncated']).toBe(true);
    expect(partitionNewRelicBatch(['é'.repeat(100), 'é'.repeat(100)], JSON.stringify, 300)).toHaveLength(2);
    expect(() => partitionNewRelicBatch(['x'.repeat(400)], JSON.stringify, 300)).toThrow();
  });
  it('serializes equivalent Convex resources, native fields and log API records', async () => {
    const targets = resolveConvexOtlpTargets({ connectors: { newrelic: { enabled: true, licenseKey: 'key', serviceName: 'convex', environment: 'production', logs: { transport: 'log-api' } } } });
    const send = mock(async (_body: string) => ({ ok: true }));
    await sendOtlpLog({ timestamp: '2026-10-14T00:00:00Z', level: 'info', message: 'hello', serviceName: 'convex', attributes: {} }, { enabled: true, serviceName: 'convex', headers: {}, targets }, send);
    const body = JSON.parse(send.mock.calls[0]![0]);
    expect(body[0].logs[0].attributes['deployment.environment.name']).toBe('production'); expect(body[0].logs[0].message).toBe('hello');
    expect(Object.keys(body[0])).toEqual(['logs']);
  });
});

describe('New Relic HTTP telemetry', () => {
  it('sends compressed events and gauge/count/summary metrics with distinct wire formats', async () => {
    const received: any[] = [];
    const url = server((request, body) => { received.push({ path: new URL(request.url).pathname, key: request.headers.get('api-key'), body }); return Response.json({}); });
    const client = createNewRelicHttpClient({ enabled: true, licenseKey: 'ingest', accountId: 123, events: { enabled: true, endpoint: `${url}/events` }, environment: 'prod' }, { metricsEndpoint: `${url}/metrics` });
    client.recordEvent('Checkout', { orderId: '1', password: 'secret' });
    client.recordMetric({ type: 'gauge', name: 'temperature', value: 20 });
    client.recordMetric({ type: 'count', name: 'requests', value: 3, intervalMs: 1000 });
    client.recordMetric({ type: 'summary', name: 'latency', value: { count: 2, sum: 6, min: 2, max: 4 }, intervalMs: 1000 });
    expect((await client.flush()).status).toBe('delivered');
    expect(received).toHaveLength(2); expect(received[0].key).toBe('ingest');
    expect(received[0].body[0]).toMatchObject({ eventType: 'Checkout', password: '[REDACTED]' });
    expect(received[1].body[0].metrics).toHaveLength(3); expect(received[1].body[0].metrics[1]['interval.ms']).toBe(1000);
    expect(client.getStatus().accepted).toBe(4); await client.shutdown();
    expect(() => client.recordEvent('Checkout')).toThrow('shut down');
  });
  it('rejects invalid values and reserved fields before sending', () => {
    const client = createNewRelicHttpClient({ enabled: true, licenseKey: 'key', accountId: 1, events: { enabled: true } });
    expect(() => client.recordEvent('bad type')).toThrow();
    expect(() => client.recordEvent('Good', { eventType: 'spoof' })).toThrow();
    expect(() => client.recordMetric({ type: 'gauge', name: 'x', value: Infinity })).toThrow();
    expect(() => client.recordMetric({ type: 'count', name: 'x', value: 1, intervalMs: 0 })).toThrow();
    expect(() => client.recordMetric({ type: 'summary', name: 'x', value: { count: 1, sum: 1, min: 2, max: 1 }, intervalMs: 1 })).toThrow();
  });
  it('retries transient failures, treats authentication as permanent, and reports failures', async () => {
    let requests = 0;
    const url = server(() => { requests++; return new Response(null, { status: requests === 1 ? 429 : 202, headers: { 'retry-after': '0' } }); });
    const client = createNewRelicHttpClient({ enabled: true, licenseKey: 'key', accountId: 1, events: { enabled: true, endpoint: url } });
    client.recordEvent('Test'); expect((await client.flush()).status).toBe('delivered'); expect(requests).toBe(2);
    let denied = 0;
    const bad = createNewRelicHttpClient({ enabled: true, licenseKey: 'key', accountId: 1, events: { enabled: true, endpoint: server(() => { denied++; return new Response('secret-body', { status: 401 }); }) } });
    bad.recordEvent('Test'); const result = await bad.flush(); expect(result.status).toBe('failed'); expect(denied).toBe(1); expect(result.error).not.toContain('secret-body');
  });
  it('reports terminal errors when bound to the shared delivery queue', async () => {
    const client = createNewRelicHttpClient({ enabled: true, licenseKey: 'key', accountId: 1, events: { enabled: true, endpoint: server(() => new Response(null, { status: 403 })) } });
    const config = mergeBlypConfig(DEFAULT_CONFIG, { connectors: { delivery: { enabled: false, pollIntervalMs: 1 } } });
    const manager = new ConnectorDeliveryManager(config.connectors.delivery);
    manager.bindTarget(client); client.recordEvent('Denied'); await manager.flush();
    expect((await client.flush()).status).toBe('failed'); expect(client.getStatus().pending).toBe(0); await manager.shutdown();
  });
});

describe('New Relic account API', () => {
  it('uses user keys and GraphQL variables, discovers accounts, and scopes queries/entities', async () => {
    const calls: any[] = [];
    const endpoint = server((request, body) => {
      calls.push({ body, key: request.headers.get('api-key') });
      return Response.json({ data: { actor: body.query.includes('BlypAccounts') ? { accounts: [{ id: 123, name: 'prod' }] } : body.query.includes('BlypEntity') ? { entity: { guid: 'g', accountId: 456 } } : { account: { nrql: { results: [{ count: 2 }] } } } } });
    });
    const client = createNewRelicApiClient({ userApiKey: 'user-key', accountId: 123, endpoint });
    expect((await client.checkConnection()).connected).toBe(true);
    expect(await client.queryNrql('SELECT count(*) FROM Log')).toEqual([{ count: 2 }]);
    expect(calls[1].body.variables).toMatchObject({ accountId: 123, nrql: 'SELECT count(*) FROM Log' }); expect(calls[1].key).toBe('user-key');
    await expect(client.getEntity('g')).rejects.toMatchObject({ kind: 'account' });
    await expect(client.queryNrql('SELECT * FROM Log', { accountId: 456 })).rejects.toThrow();
    const unscoped = createNewRelicApiClient({ userApiKey: 'key', endpoint });
    await expect(unscoped.queryNrql('SELECT * FROM Log')).rejects.toThrow();
  });
  it('rejects partial GraphQL errors and sanitizes authentication failures', async () => {
    const graphql = createNewRelicApiClient({ userApiKey: 'secret', endpoint: server(() => Response.json({ data: { actor: {} }, errors: [{ message: 'secret', extensions: { code: 'FORBIDDEN' } }] })) });
    await expect(graphql.listAccounts()).rejects.toMatchObject({ kind: 'permission' });
    const denied = createNewRelicApiClient({ userApiKey: 'secret', endpoint: server(() => new Response('secret', { status: 401 })) });
    try { await denied.listAccounts(); throw new Error('Expected error'); } catch (error) { expect(error).toBeInstanceOf(NewRelicApiError); expect(String(error)).not.toContain('secret'); }
  });
});
