import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createWorkersLogger, requestTraceId } from '../src/frameworks/workers';
import { version } from '../package.json';
import { createStandaloneLogger } from '../src/frameworks/standalone';
import { resetConfigCache, resolveConfig } from '../src/core/config';
import { createCloudSender, type CloudIngestBatch } from '../src/connectors/cloud';

describe('Cloud destination', () => {
  const requests: { batch: CloudIngestBatch; headers: Headers; url: string }[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let status: number;
  let firstStatus: number | undefined;
  let accepted: number | undefined;
  const cloud = { projectKey: 'blyp_proj_test', apiKey: 'bly_test', host: '' };

  beforeEach(() => {
    resetConfigCache();
    requests.length = 0;
    status = 200;
    firstStatus = undefined;
    accepted = undefined;
    server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const batch = await request.json() as CloudIngestBatch;
        requests.push({ batch, headers: request.headers, url: request.url });
        if (firstStatus && requests.length === 1) return Response.json({}, { status: firstStatus });
        if (status === 413 && batch.events.length === 1) status = 200;
        return Response.json({ accepted: accepted ?? batch.events.length }, { status });
      },
    });
    cloud.host = server.url.href;
  });

  afterEach(() => {
    server.stop(true);
    resetConfigCache();
  });

  it('delivers every batch and preserves redacted context through shutdown', async () => {
    const logger = createStandaloneLogger({
      pretty: false, destination: 'cloud', cloud: { ...cloud, batchSize: 2, region: 'eu' },
    }).child({ service: 'checkout' });
    for (let i = 0; i < 5; i++) logger.warning('event ' + i, { traceId: 'trace', password: 'secret' });
    expect(await logger.shutdown()).toMatchObject({ status: 'delivered' });
    expect(requests.map(r => r.batch.events.length)).toEqual([2, 2, 1]);
    const first = requests[0]!;
    expect(first.url).toBe(cloud.host + 'ingest');
    expect(first.headers.get('Authorization')).toBe('Bearer bly_test');
    expect(first.headers.get('X-Blyp-Project-Id')).toBe(cloud.projectKey);
    expect(first.headers.get('X-Blyp-Region')).toBe('eu');
    expect(first.batch.meta.sdkVersion).toBe(version);
    expect(first.batch.events[0]).toMatchObject({ level: 'warn', traceId: 'trace', fields: { service: 'checkout' } });
    expect(JSON.stringify(first.batch)).not.toContain('secret');
  });

  it('sends partial batches on the timer without a manual flush', async () => {
    const sender = createCloudSender({ cloud: { ...cloud, flushIntervalMs: 10 } });
    sender.send({ message: 'timer', level: 'info', timestamp: new Date().toISOString() });
    for (let i = 0; i < 100 && !requests.length; i++) await Bun.sleep(10);
    expect(requests[0]?.batch.events[0]?.message).toBe('timer');
    await sender.flush();
    expect(requests).toHaveLength(1);
  });

  it('does not claim delivery for an incomplete receipt', async () => {
    accepted = 0;
    const sender = createCloudSender({ cloud });
    sender.send({ message: 'test', level: 'info', timestamp: new Date().toISOString() });
    await expect(sender.flush()).rejects.toThrow('acknowledge');
  });

  it('splits oversized batches without truncating events', async () => {
    status = 413;
    const sender = createCloudSender({ cloud });
    for (const message of ['first', 'last']) sender.send({ message, level: 'info', timestamp: new Date().toISOString() });
    await sender.flush();
    expect(new Set(requests.map(r => r.headers.get('Idempotency-Key'))).size).toBe(3);
    expect(requests.slice(1).map(r => r.batch.events[0]?.message)).toEqual(['first', 'last']);
  });

  it('reuses the batch and key on a transient retry and rotates the key for identical new events', async () => {
    firstStatus = 502;
    const sender = createCloudSender({ cloud: { ...cloud, batchSize: 1 } });
    const event = { level: 'info' as const, message: 'repeat', timestamp: new Date().toISOString() };
    for (let i = 0; i < 2; i++) sender.send(event);
    await sender.flush();
    const keys = requests.map(r => r.headers.get('Idempotency-Key'));
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(requests[1]!.batch).toEqual(requests[0]!.batch);
  });

  it('stops after one retry when the gateway remains unavailable', async () => {
    status = 503;
    const sender = createCloudSender({ cloud });
    sender.send({ level: 'info', message: 'down', timestamp: new Date().toISOString() });
    await expect(sender.flush()).rejects.toThrow('503');
    expect(requests).toHaveLength(2);
  });

  it('reports rejected credentials without exposing them', async () => {
    status = 401;
    const logger = createStandaloneLogger({ destination: 'cloud', cloud });
    logger.info('hello');
    const result = await logger.flush();
    expect(result).toMatchObject({ status: 'failed', destinations: { sink: { error: expect.stringContaining('401') } } });
    expect(JSON.stringify(result)).not.toContain(cloud.apiKey);
    expect(requests).toHaveLength(1);
  });

  it('captures the caller and thrown error with the correct function and deployment', async () => {
    const git = { provider: 'github' as const, repositoryFullName: 'example/app', branch: 'release', commitSha: 'abc123' };
    const logger = createStandaloneLogger({ pretty: false, destination: 'cloud', cloud: { ...cloud, git } });
    function processOrder() { logger.info('order received'); }
    function chargeCard() { throw new Error('declined'); }
    processOrder();
    try { chargeCard(); } catch (error) { logger.error('payment failed', error); }
    await logger.flush();
    const batch = requests[0]!.batch;
    expect(batch.meta.git).toEqual(git);
    expect(batch.events[0]?.source).toMatchObject({ file: 'tests/cloud.test.ts', function: 'processOrder' });
    expect(batch.events[1]?.source).toMatchObject({ file: 'tests/cloud.test.ts', function: 'chargeCard' });
    expect(batch.events[1]?.stack).toContain('declined');
  });

  it('correlates Worker logs and emits a single safe HTTP summary', async () => {
    const parent = '1234567890abcdef1234567890abcdef';
    const request = new Request('https://example.org/cart/private-id?token=private', {
      headers: { traceparent: '00-' + parent + '-2222222222222222-01', authorization: 'Bearer private' },
    });
    const work: Promise<void>[] = [];
    const logger = createWorkersLogger(request, { cloud, route: '/cart/:id', waitUntil: task => work.push(task) });
    function loadCart() { logger.info('opening cart'); }
    loadCart();
    logger.emit({ status: 403 });
    logger.emit({ status: 200 });
    await Promise.all(work);
    const events = requests.flatMap(r => r.batch.events);
    expect(events.map(e => e.traceId)).toEqual([parent, parent]);
    expect(events[0]?.source?.function).toBe('loadCart');
    expect(events[1]?.fields.http).toMatchObject({ method: 'GET', path: '/cart/:id', status: 403, durationMs: expect.any(Number) });
    expect(JSON.stringify(events)).not.toContain('private');
  });

  it('generates one ID per Worker request when traceparent is missing or invalid', () => {
    const first = new Request('https://example.org/', { headers: { traceparent: '00-' + '0'.repeat(32) + '-2222222222222222-01' } });
    expect(requestTraceId(first)).toMatch(/^[0-9a-f]{32}$/);
    expect(requestTraceId(first)).toBe(requestTraceId(first));
    expect(requestTraceId(first)).not.toBe('0'.repeat(32));
    expect(requestTraceId(first)).not.toBe(requestTraceId(first.clone()));
  });

  it('validates configuration and disables file writes', () => {
    expect(resolveConfig({ destination: 'cloud', cloud }).file.enabled).toBe(false);
    expect(() => createCloudSender({ cloud: { ...cloud, projectKey: 'bad' } })).toThrow('BLYP_PROJECT_KEY');
    expect(() => createCloudSender({ cloud: { ...cloud, apiKey: '' } })).toThrow('BLYP_CLOUD_API_KEY');
    expect(() => createCloudSender({ cloud: { ...cloud, host: 'http://example.com' } })).toThrow('HTTPS');
    expect(() => createCloudSender({ cloud: { ...cloud, batchSize: 501 } })).toThrow('batchSize');
  });
});
