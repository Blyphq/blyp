import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hyper, type HyperApp } from '@hyper/core';
import { createHyperLogger, type HyperLoggerConfig } from '@blyp/core/hyperjs';
import { createApp } from '../src/app.ts';
import { browserEvent, scenarios } from '../src/scenarios.ts';

let logDir: string;
const cleanup: (() => Promise<void>)[] = [];

beforeEach(() => { logDir = mkdtempSync(join(tmpdir(), 'blyp-hyper-demo-')); });
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
});

function records(file = 'log.ndjson') {
  const path = join(logDir, file);
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

function client(app: HyperApp, native = false) {
  cleanup.push(() => app.dispose());
  if (native) {
    expect(Object.keys(app.routes).length).toBeGreaterThan(0);
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, routes: app.routes, fetch: app.fetch });
    cleanup.push(() => server.stop(true));
    return (path: string, init?: RequestInit) => fetch(new URL(path, server.url), { redirect: 'manual', ...init });
  }
  return async (path: string, init?: RequestInit) => app.fetch(new Request('http://localhost' + path, init));
}

function setup(options: HyperLoggerConfig = {}, native = false) {
  return client(createApp({ logDir, ...options }).build(), native);
}

function event(body: unknown): RequestInit {
  return { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
}

for (const native of [false, true]) {
  describe(native ? 'Bun native HTTP' : 'Hyper app.fetch', () => {
    for (const scenario of scenarios()) {
      test(scenario.name, async () => {
        const send = setup({}, native);
        const response = await send(scenario.path, {
          method: scenario.method,
          headers: { 'content-type': 'application/json', ...scenario.headers },
          ...(scenario.body ? { body: JSON.stringify(scenario.body) } : {}),
        });
        const trace = response.headers.get('x-blyp-trace-id');
        expect(trace).toMatch(/^trace_/);
        expect(response.status).toBe(scenario.status);
        const text = await response.text();
        const rows = records();
        expect(rows).toHaveLength(scenario.count);
        for (const row of rows) expect(row.traceId).toBe(trace);
        const preview = await send('/demo/traces/' + trace);
        const display = await preview.json();
        expect(display).toHaveLength(rows.length);
        expect(JSON.stringify(display)).not.toMatch(/"stack"|"headers"|"session"/);
        expect(records()).toHaveLength(rows.length);
        const last = rows.at(-1);
        if (scenario.status >= 400 && scenario.count) {
          expect(last).toMatchObject({ level: 'error', data: {
            type: 'http_error', method: scenario.method, url: scenario.path, statusCode: scenario.status,
          } });
          expect(records('log.error.ndjson')).toEqual(rows);
        }
        if (scenario.status === 405) expect(response.headers.get('allow')).toContain('GET');
        if (scenario.status === 409) expect(last.data).toMatchObject({ code: 'already_shipped', fix: 'Request a return after delivery.' });
        if (scenario.status === 500) {
          expect(text).not.toContain('Inventory service offline');
          expect(last.data.error).toBe('Inventory service offline');
        }
        if (scenario.status === 201) {
          expect(last).toMatchObject({ groupId: 'checkout', totalCents: 2500, status: 201, route: '/checkout' });
          expect(last.events).toHaveLength(2);
        }
        if (scenario.status === 200 && scenario.path.startsWith('/orders/')) {
          expect(JSON.parse(text).traceId).toBe(trace);
          expect(last.data).toMatchObject({ type: 'http_request', route: '/orders/:id', service: 'store' });
          expect(rows[0].bindings.orderId).toBe(JSON.parse(text).orderId);
          for (const row of rows) expect(row.auth?.actor.id).toBe(scenario.headers ? 'customer_42' : undefined);
        }
        if (scenario.path === '/pickup') {
          expect(rows[0].data).toEqual({ password: '[REDACTED]', pickupCode: '[REDACTED]', locker: 7 });
          expect(JSON.stringify(rows)).not.toMatch(/demo-only|demo-1902/);
        }
        if (scenario.status === 204) {
          expect(text).toBe('');
          expect(last.data).toMatchObject({ type: 'client_log', serverContext: { storefront: 'demo' }, data: { pickupCode: '[REDACTED]' } });
        }
      });
    }

    test('separates 32 overlapping requests and their actor bindings', async () => {
      const send = setup({}, native);
      const responses = await Promise.all(Array.from({ length: 32 }, async (_, i) => {
        const res = await send('/orders/' + i, { headers: i % 2 ? { 'x-demo-customer': 'ada' } : {} });
        const trace = res.headers.get('x-blyp-trace-id');
        expect(await res.json()).toMatchObject({ traceId: trace, orderId: String(i) });
        return trace;
      }));
      expect(new Set(responses).size).toBe(32);
      const logs = records();
      expect(logs).toHaveLength(64);
      for (const [i, trace] of responses.entries()) {
        const pair = logs.filter(log => log.traceId === trace);
        expect(pair).toHaveLength(2);
        expect(pair[0].bindings.orderId).toBe(String(i));
        expect(pair[1].data.url).toBe('/orders/' + i);
        for (const row of pair) expect(row.auth?.actor.id).toBe(i % 2 ? 'customer_42' : undefined);
      }
    });

    test('preserves raw request bytes and the scoped structured logger', async () => {
      const send = setup({}, native);
      const res = await send('/receipt', { method: 'POST', body: new Uint8Array([0, 255, 7]) });
      expect(await res.json()).toEqual({ bytes: 3 });
      expect(records()).toHaveLength(1);
      expect(records()[0]).toMatchObject({ groupId: 'receipt', bytes: 3, traceId: res.headers.get('x-blyp-trace-id') });
    });

    test('preserves redirects, headers and query privacy', async () => {
      const send = setup({}, native);
      const res = await send('/latest?search=private-query', {
        headers: { cookie: 'id=demo-cookie', authorization: 'Bearer private-token' },
      });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/orders/1042');
      expect(records()[0].data).toMatchObject({ url: '/latest', statusCode: 302 });
      expect(JSON.stringify(records())).not.toMatch(/private-query|demo-cookie|private-token/);
    });

    test('preserves HEAD and automatic OPTIONS semantics', async () => {
      const send = setup({}, native);
      const head = await send('/orders/1', { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('x-blyp-trace-id')).toMatch(/^trace_/);
      const options = await send('/orders/1', { method: 'OPTIONS' });
      expect(options.status).toBe(204);
      expect(options.headers.get('allow')).toContain('GET');
      expect(records().filter(row => row.data.type === 'http_request').map(row => row.data.method))
        .toEqual(['HEAD', 'OPTIONS']);
    });

    test('handles malformed JSON before the handler', async () => {
      const send = setup({}, native);
      expect((await send('/checkout', { ...event({}), body: '{' })).status).toBe(400);
      expect(records()).toHaveLength(1);
      expect(records()[0].data).toMatchObject({ type: 'http_error', statusCode: 400 });
    });
  });
}

describe('Plugin controls', () => {
  test('reads the configured file directory and skips incomplete trace records', async () => {
    const dir = join(logDir, 'custom');
    const send = setup({ file: { dir } });
    const id = (await send('/orders/1042')).headers.get('x-blyp-trace-id');
    expect(id).toBeTruthy();
    appendFileSync(join(dir, 'log.ndjson'), `{"traceId":"${id}",`);
    const response = await send('/demo/traces/' + id);
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveLength(2);
  });

  test('serves the inspector and its assets without logging the inspector itself', async () => {
    const send = setup({}, true);
    for (const [path, content] of [['/', 'Trace explorer'], ['/demo/styles.css', '.workspace'], ['/demo/inspector.js', 'function renderRecord']] as const) {
      const response = await send(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(content);
    }
    expect(await (await send('/demo/scenarios')).json()).toHaveLength(scenarios().length);
    expect(await (await send('/demo/traces/trace_unknown')).json()).toEqual([]);
    expect(records()).toHaveLength(0);
  });

  test('keeps manually logged messages when automatic and error logs are disabled', async () => {
    const send = setup({ autoLogging: false, logErrors: false, clientLogging: false });
    await send('/orders/7');
    await send('/staff');
    expect((await send('/inngest', event(browserEvent()))).status).toBe(404);
    expect(records().map(row => row.message)).toEqual(['Order loaded']);
  });

  test('applies ignore paths after include paths and evaluates custom ignore rules', async () => {
    const send = setup({ includePaths: ['/staff', '/orders/**', '/latest'], ignorePaths: ['/orders/**'],
      autoLogging: { ignore: ({ req }) => req.url.endsWith('/latest') } });
    await send('/orders/6/cancel', { method: 'POST' });
    await send('/latest');
    await send('/missing');
    await send('/staff');
    expect(records()).toHaveLength(1);
    expect(records()[0].data.url).toBe('/staff');
  });

  test('honors a custom ingestion path, incoming trace and server-resolved actor', async () => {
    const send = setup({ clientLogging: { path: '/browser' } });
    const init = event({ ...browserEvent(), traceId: 'trace_browser' });
    const res = await send('/browser', { ...init, headers: { 'x-demo-customer': 'ada' } });
    expect(res.status).toBe(204);
    expect(res.headers.get('x-blyp-trace-id')).not.toBe('trace_browser');
    expect(records()[0]).toMatchObject({ traceId: 'trace_browser',
      auth: { actor: { id: 'customer_42' }, claims: { source: 'client_ingestion' } } });
    expect((await send('/inngest', init)).status).toBe(404);
  });

  test('gives an explicit POST route priority over ingestion', async () => {
    const app = createApp({ logDir }).post('/inngest', () => new Response('application', { status: 202 }));
    const send = client(app.build(), true);
    const res = await send('/inngest', event(browserEvent()));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('application');
    expect(records()).toHaveLength(0);
  });

  test('captures early plugin responses, middleware failures and streams', async () => {
    const app = new Hyper().use(createHyperLogger({ logDir }))
      .use({ name: 'early', request: { preRoute: ({ req }) =>
        req.url.endsWith('/early') ? new Response(null, { status: 204 }) : undefined } })
      .get('/gated', { use: [() => { throw new Error('Guard rejected'); }] }, () => 'unreachable')
      .get('/stream', () => new Response(new Blob(['first', 'second']).stream()));
    const send = client(app.build());
    expect((await send('/early')).status).toBe(204);
    expect((await send('/gated')).status).toBe(500);
    expect(await (await send('/stream')).text()).toBe('firstsecond');
    expect(records().map(row => row.data.statusCode)).toEqual([204, 500, 200]);
    expect(records()[1].data.error).toBe('Guard rejected');
  });

  test('flushes batched database writes before the response using a Prisma test double', async () => {
    const rows: unknown[] = [];
    const blypLog = { async create({ data }: { data: unknown }) { await Bun.sleep(5); rows.push(data); } };
    const send = setup({ destination: 'database', database: {
      dialect: 'postgres', adapter: { type: 'prisma', client: { blypLog } },
      delivery: { strategy: 'batch', batchSize: 10, flushIntervalMs: 60000 },
    } });
    const res = await send('/orders/9');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ traceId: res.headers.get('x-blyp-trace-id') });
    expect(records()).toHaveLength(0);
  });

  test('flushes to a local HTTP receiver and handles missing targets and receiver failures', async () => {
    const received: unknown[] = [];
    let status = 204;
    const receiver = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      received.push(await req.json());
      return new Response(null, { status });
    } });
    cleanup.push(() => receiver.stop(true));
    const send = setup({ destination: 'none', clientLogging: true,
      connectors: { http: [{ name: 'local', enabled: true, endpoint: receiver.url.href }] } });
    const res = await send('/pickup');
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({ payload: { traceId: res.headers.get('x-blyp-trace-id') } });
    expect(JSON.stringify(received)).not.toContain('demo-1902');
    expect((await send('/inngest', event(browserEvent()))).status).toBe(400);
    const forward = (name: string) => send('/inngest', event({ ...browserEvent(), connector: { type: 'http', name } }));
    const unavailable = await forward('absent');
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('x-blyp-http-status')).toBe('missing');
    expect((await forward('local')).status).toBe(204);
    expect(received.at(-1)).toMatchObject({ source: 'client' });
    status = 503;
    const deliveryErrors = spyOn(console, 'error');
    try {
      expect((await send('/latest')).status).toBe(302);
      expect(deliveryErrors).toHaveBeenCalledWith(
        expect.stringContaining('Failed to deliver log to HTTP target "local"'), 'HTTP 503'
      );
    } finally {
      deliveryErrors.mockRestore();
    }
    expect(received.at(-1)).toMatchObject({ payload: { data: { url: '/latest' } } });
    expect(records()).toHaveLength(0);
  });
});
