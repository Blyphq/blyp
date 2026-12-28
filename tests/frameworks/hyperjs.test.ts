import * as api from '@opentelemetry/api';
import { registerRequestTelemetry } from '../../src/connectors/newrelic/request-runtime';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createStructuredLog } from '../../src';
import { resetConfigCache } from '../../src/core/config';
import {
  createHyperLogger,
  createLogger,
  type HyperLoggerConfig,
  type HyperLoggerContext,
} from '../../src/frameworks/hyperjs';
import { getActiveRequestTraceId } from '../../src/frameworks/shared';
import { createClientPayload } from '../helpers/client-payload';
import { makeTempDir, readJsonLines } from '../helpers/fs';

describe('HyperJS integration', () => {
  const fixture = makeTempDir('blyp-hyper-core-');
  let core: { Hyper: new () => any; createError: (init: object) => Error };
  let logDir: string;

  beforeAll(async () => {
    // Use the pinned CLI's bundled core so these are real, offline Hyper requests.
    // The CLI ships raw TypeScript with app-local imports, so load it at runtime.
    const { applyComponents, createRegistryClient, defaultConfig, readLock } =
      await import(import.meta.resolve('@usehyper/cli'));
    await applyComponents(['core'], {
      cwd: fixture,
      config: defaultConfig(),
      lock: await readLock(fixture),
      client: createRegistryClient({ offline: true }),
      dryRun: false,
      force: false,
    });
    core = await import(path.join(fixture, 'src/hyper/core/index.ts'));
  });

  afterAll(() => fs.rmSync(fixture, { recursive: true, force: true }));

  beforeEach(() => {
    resetConfigCache();
    logDir = makeTempDir('blyp-hyper-logs-');
  });

  afterEach(() => {
    fs.rmSync(logDir, { recursive: true, force: true });
    resetConfigCache();
  });

  function server(config: HyperLoggerConfig = {}) {
    return new core.Hyper().use(createLogger({ logDir, pretty: false, ...config }));
  }

  function request(url: string, init?: RequestInit) {
    return new Request('http://localhost' + url, init);
  }

  function records() {
    return readJsonLines(path.join(logDir, 'log.ndjson'));
  }

  it('finishes telemetry on stream completion, cancellation and read failure', async () => {
    const statuses: unknown[] = [];
    const serviceName = 'hyper-stream';
    const unregister = registerRequestTelemetry({
      api, serviceName,
      requestCount: { add(_, attributes) { statuses.push(attributes['http.response.status_code']); } },
    });
    const app = server({ connectors: { newrelic: { serviceName, enabled: false } } })
      .get('/stream', async () => new Response(new Blob(['ok']).stream()))
      .get('/cancel', () => new ReadableStream())
      .get('/fail', () => new Response(new ReadableStream({
        pull(controller) { controller.error(new Error('stream failed')); },
      }))).build();
    try {
      const response = await app.fetch(request('/stream'));
      expect(statuses).toEqual([]);
      expect(await response.text()).toBe('ok');
      expect(statuses).toEqual([200]);
      await (await app.fetch(request('/cancel'))).body.cancel();
      expect(statuses).toEqual([200, 499]);
      const failed = await app.fetch(request('/fail'));
      await expect(failed.text()).rejects.toThrow('stream failed');
      expect(statuses).toEqual([200, 499, 500]);
    } finally {
      unregister();
      await app.dispose();
    }
  });

  it('keeps the location and trace header on a native redirect', async () => {
    const app = server().get('/go', () => Response.redirect('http://localhost/next')).build();
    const response = await app.fetch(request('/go'));
    await app.dispose();
    expect(response.headers.get('location')).toBe('http://localhost/next');
    expect(response.headers.get('x-blyp-trace-id')).toBe(records()[0]?.traceId);
    expect(records()[0]?.data).toMatchObject({ statusCode: 302 });
  });

  it('isolates concurrent handlers, propagates traces and redacts custom fields', async () => {
    expect(createLogger).toBe(createHyperLogger);
    const app = server({
      customProps: ({ route }) => ({ template: route?.path }),
      redact: { keys: ['internalNote'] },
    }).get('/users/:id', async ({ ctx }: { ctx: HyperLoggerContext }) => {
      await Bun.sleep(1);
      ctx.blypLog.info('loaded', { internalNote: 'private-value' });
      return new Response(ctx.blypTraceId, { status: 201, headers: { 'x-test': 'kept' } });
    }).build();

    const responses: Response[] = await Promise.all([1, 2].map(id =>
      app.fetch(request('/users/' + id + '?secret=hidden', { headers: { authorization: 'private-token' } }))
    ));
    await app.dispose();
    const logs = records();
    expect(logs).toHaveLength(4);
    expect(JSON.stringify(logs)).not.toMatch(/hidden|private-token|private-value/);
    const traces = new Set<string>();
    for (const [i, response] of responses.entries()) {
      const traceId = await response.text();
      traces.add(traceId);
      expect(traceId).toMatch(/^trace_/);
      expect(response.headers.get('x-blyp-trace-id')).toBe(traceId);
      expect(response.headers.get('x-test')).toBe('kept');
      const matching = logs.filter(log => log.traceId === traceId);
      expect(matching[0]).toMatchObject({ message: 'loaded', data: { internalNote: '[REDACTED]' } });
      expect(matching[1]?.data).toMatchObject({
        type: 'http_request', url: '/users/' + (i + 1), template: '/users/:id', statusCode: 201,
      });
    }
    expect(traces.size).toBe(2);
    expect(getActiveRequestTraceId()).toBeUndefined();
  });

  it('logs the final status once for thrown errors, returned errors and unmatched requests', async () => {
    const app = server()
      .get('/conflict', () => { throw core.createError({ status: 409, message: 'Duplicate', code: 'duplicate' }); })
      .get('/boom', () => { throw new Error('internal failure'); })
      .get('/denied', () => new Response(null, { status: 403 }))
      .build();

    const cases = [['/conflict', 409], ['/boom', 500], ['/denied', 403], ['/missing', 404]] as const;
    for (const [url, status] of cases) {
      const response = await app.fetch(request(url));
      expect(response.status).toBe(status);
      expect(response.headers.get('x-blyp-trace-id')).toMatch(/^trace_/);
      expect(await response.text()).not.toContain('internal failure');
    }
    await app.dispose();
    const logs = records();
    expect(logs).toHaveLength(cases.length);
    for (const [i, [url, statusCode]] of cases.entries()) {
      expect(logs[i]?.data).toMatchObject({ type: 'http_error', url, statusCode });
    }
    expect(logs[0]?.data).toMatchObject({ error: 'Duplicate', code: 'duplicate' });
    expect(logs[1]?.data).toMatchObject({ error: 'internal failure' });
  });

  it('binds structured logs and auth to the active request without an automatic duplicate', async () => {
    const app = server({
      auth: {
        betterAuth: { api: { async getSession() { return { user: { id: 'u1' }, session: { id: 's1' } }; } } },
        enrich: async ({ source }) => ({ claims: { source } }),
      },
    }).post('/checkout', async () => {
      await Promise.resolve();
      createStructuredLog('purchase').emit({ status: 200 });
      return 'ok';
    }).build();

    const response = await app.fetch(request('/checkout', { method: 'POST' }));
    await app.dispose();
    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({
      method: 'POST', path: '/checkout', groupId: 'purchase',
      traceId: response.headers.get('x-blyp-trace-id'),
      auth: { provider: 'better-auth', claims: { source: 'request' } },
    });
  });

  it('filters automatic requests and errors by path', async () => {
    const app = server({
      includePaths: ['/api/**'],
      ignorePaths: ['/api/internal/**'],
      autoLogging: { ignore: ({ req }) => req.url.endsWith('/ping') },
    }).get('/api/ping', 'ok').get('/api/public', 'ok').build();
    for (const url of ['/api/public', '/api/ping', '/api/internal/error', '/other']) {
      await app.fetch(request(url));
    }
    await app.dispose();
    expect(records()).toHaveLength(1);
    expect(records()[0]?.data).toMatchObject({ url: '/api/public' });
  });

  it('leaves routing intact when automatic logs and client ingestion are disabled', async () => {
    const app = server({ clientLogging: false, autoLogging: false, logErrors: false })
      .get('/inngest', 'ok')
      .build();
    const response = await app.fetch(request('/inngest', {
      method: 'POST', body: JSON.stringify(createClientPayload()),
    }));
    expect(response.status).toBe(405);
    expect(response.headers.get('x-blyp-trace-id')).toMatch(/^trace_/);
    expect((await app.fetch(request('/inngest'))).status).toBe(200);
    await app.dispose();
    expect(records()).toHaveLength(0);
  });

  it('ingests client events on unmatched POSTs and respects application routes', async () => {
    const app = server({
      clientLogging: {
        path: '/logs',
        validate: ({ req }) => req.headers.has('x-allow'),
        enrich: ({ req }) => ({ method: req.method }),
      },
    }).get('/logs', 'existing').build();
    const post = (body: unknown, allow = true) => app.fetch(request('/logs', {
      method: 'POST', body: JSON.stringify(body),
      headers: allow ? { 'x-allow': 'yes' } : {},
    }));
    expect(await (await app.fetch(request('/logs'))).text()).toBe('existing');
    expect((await post({})).status).toBe(400);
    expect((await post(createClientPayload(), false)).status).toBe(403);
    const response = await post(createClientPayload());
    expect(response.status).toBe(204);
    expect(response.headers.get('x-blyp-trace-id')).toMatch(/^trace_/);
    await app.dispose();
    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({
      message: '[client] frontend rendered', data: { serverContext: { method: 'POST' } },
    });
  });
});
