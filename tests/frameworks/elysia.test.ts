import { Elysia } from 'elysia';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createStructuredLog, getActiveRequestTraceId } from '../../src';
import { createElysiaLogger } from '../../src/frameworks/elysia';
import type { ElysiaContext } from '../../src/types/frameworks/elysia';
import { resetConfigCache } from '../../src/core/config';
import { logger as rootLogger } from '../../src/frameworks/standalone';
import { createClientPayload } from '../helpers/client-payload';
import { makeTempDir, readJsonLines, waitForFileFlush } from '../helpers/fs';

describe('Elysia Integration', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = makeTempDir('blyp-elysia-');
    resetConfigCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
    resetConfigCache();
  });

  it('retains lazy Bun request headers for deferred access logs over HTTP', async () => {
    const plugin = createElysiaLogger({
      pretty: false, requestDetails: 'minimal', logDir: tempDir,
      customProps: ({ request }) => ({ requestId: request.headers.get('x-request-id') }),
    });
    const app = new Elysia().use(plugin)
      .get('/ok', () => 'ok')
      .get('/signin', () => new Response('no', { status: 429 }));
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0, fetch: request => app.handle(request),
    });
    try {
      const ids = Array.from({ length: 16 }, (_, i) => 'id-' + i);
      await Promise.all(ids.map(async (id, i) => {
        const route = i % 2 ? '/ok' : '/signin';
        const res = await fetch('http://127.0.0.1:' + server.port + route, {
          headers: { 'x-request-id': id },
        });
        await res.text();
        expect(res.status).toBe(i % 2 ? 200 : 429);
      }));
      await new Promise<void>(resolve => setImmediate(resolve));
      await plugin.decorator.log.flush();
      const rows = readJsonLines(path.join(tempDir, 'log.ndjson'));
      expect(rows.map(row => (row.data as { requestId: string }).requestId).sort()).toEqual(ids.sort());
    } finally {
      await server.stop(true);
      await plugin.decorator.log.shutdown();
    }
  });

  it('logs the actual Elysia response exactly once, including refused sign-ins and handled errors', async () => {
    const plugin = createElysiaLogger({
      pretty: false,
      logDir: tempDir,
      customProps: ({ blypTraceId }) => ({ requestId: blypTraceId }),
    });
    const app = new Elysia().use(plugin)
      .onRequest(({ path }) => {
        if (path === '/early') return new Response('refused', { status: 429 });
      })
      .onError(({ path }) => {
        if (path === '/handled') return new Response('refused', { status: 403 });
      })
      .post('/signin', async () => new Response('slow down', { status: 429 }))
      .get('/unauthorized', () => Response.json({}, { status: 401 }))
      .get('/redirect', () => Response.redirect('http://localhost/ok'))
      .get('/body', () => ({ status: 429 }))
      .get('/created', ({ set }) => { set.status = 201; return 'ok'; })
      .get('/handled', () => { throw new Error('handled'); })
      .get('/thrown', () => { throw new Error('failed'); });

    const cases = [
      ['/signin', 429], ['/unauthorized', 401], ['/redirect', 302], ['/body', 200],
      ['/early', 429], ['/created', 201], ['/handled', 403], ['/thrown', 500], ['/missing', 404],
    ] as const;
    const responses = await Promise.all(cases.map(([path]) => app.handle(
      new Request('http://localhost' + path, { method: path === '/signin' ? 'POST' : 'GET' })
    )));
    await new Promise<void>(resolve => setImmediate(resolve));
    await plugin.decorator.log.flush();
    const records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    for (const [i, [url, status]] of cases.entries()) {
      const response = responses[i]!;
      expect(response.status).toBe(status);
      const rows = records.filter(row => (row.data as { url: string }).url === url);
      expect(rows).toHaveLength(1);
      const id = response.headers.get('x-blyp-trace-id');
      expect(id).toBeString();
      expect(rows[0]?.data).toMatchObject({
        type: status >= 400 ? 'http_error' : 'http_request', statusCode: status, requestId: id,
      });
      expect(rows[0]?.traceId).toBe(id);
    }
    expect(records).toHaveLength(cases.length);
  });

  for (const aot of [true, false]) {
    it(`starts the request context before an early auth refusal (aot=${aot})`, async () => {
      const plugin = createElysiaLogger({
        pretty: false, logDir: tempDir, requestDetails: 'minimal',
        customProps: () => ({ requestId: getActiveRequestTraceId() }),
      });
      let authId: string | undefined;
      const app = new Elysia({ aot }).use(plugin)
        .onRequest(async () => {
          await Bun.sleep(5);
          authId = getActiveRequestTraceId();
          return new Response('rate limited', { status: 429 });
        })
        .post('/auth', () => 'ok');
      const response = await app.handle(new Request('http://localhost/auth', { method: 'POST' }));
      await new Promise<void>(resolve => setImmediate(resolve));
      await plugin.decorator.log.flush();
      expect(response.status).toBe(429);
      expect(authId).toBeString();
      expect(authId).toBe(response.headers.get('x-blyp-trace-id') ?? undefined);
      expect(getActiveRequestTraceId()).toBeUndefined();
      const records = readJsonLines(path.join(tempDir, 'log.ndjson'));
      expect(records).toHaveLength(1);
      expect(records[0]?.data).toMatchObject({ statusCode: 429, requestId: authId });
      expect((records[0]?.data as { responseTime: number }).responseTime).toBeGreaterThan(0);
    });

    it(`shares one ID with Pino per overlapping request (aot=${aot})`, async () => {
      const application: Array<{ msg: string; requestId?: string }> = [];
      const log = pino({
        mixin() {
          const requestId = getActiveRequestTraceId();
          return requestId ? { requestId } : {};
        },
      }, { write(line) { application.push(JSON.parse(line)); } });
      const app = new Elysia({ aot }).use(createElysiaLogger({
        pretty: false, file: { enabled: false }, requestDetails: 'minimal',
        customProps: ({ blypTraceId }) => ({ requestId: blypTraceId }),
      })).get('/auth/:id', async ({ path }) => {
        log.info('start ' + path);
        await new Promise<void>(resolve => setImmediate(resolve));
        log.info('end ' + path);
        return new Response('no', { status: 429 });
      });
      const requests: Array<{ msg: string; data: { requestId: string } }> = [];
      const paths = Array.from({ length: 16 }, (_, i) => '/auth/' + i);
      const write = process.stdout.write;
      log.info('startup');
      process.stdout.write = ((chunk: string | Uint8Array, done?: () => void) => {
        if (typeof done === 'function') done();
        requests.push(JSON.parse(String(chunk)));
        return true;
      }) as typeof process.stdout.write;
      try {
        const responses = await Promise.all(paths.map(path => app.handle(new Request('http://localhost' + path))));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(requests).toHaveLength(paths.length);
        const ids = responses.map(response => response.headers.get('x-blyp-trace-id'));
        expect(new Set(ids).size).toBe(paths.length);
        for (const [i, path] of paths.entries()) {
          expect(ids[i]).toBeString();
          expect(requests.find(row => row.msg.includes('429 ' + path + ' '))?.data.requestId).toBe(ids[i]!);
          for (const stage of ['start', 'end']) {
            expect(application.find(row => row.msg === stage + ' ' + path)?.requestId).toBe(ids[i]!);
          }
        }
      } finally {
        process.stdout.write = write;
      }
      log.info('shutdown');
      expect(application[0]).not.toHaveProperty('requestId');
      expect(application.at(-1)).not.toHaveProperty('requestId');
    });
  }

  it('awaits configured auth and isolates scoped loggers across overlapping requests', async () => {
    const app = createElysiaLogger({
      pretty: false, logDir: tempDir, requestDetails: 'minimal',
      auth: {
        betterAuth: {
          api: {
            async getSession({ headers }) {
              await Promise.resolve();
              return { user: { id: (headers as Headers).get('x-user') }, session: { id: 'session' } };
            },
          },
        },
      },
      customProps: ({ path }) => ({ routePath: path }),
    });
    const loggers = new Set<typeof rootLogger>();
    app.get('/user/:id', async ({ log, path }: { log: typeof rootLogger; path: string }) => {
      loggers.add(log);
      await new Promise<void>(resolve => setImmediate(resolve));
      log.child({ scope: path }).createStructuredLog(path).emit({ status: 200 });
      return 'ok';
    });
    const ids = ['alice', 'bob'];
    const responses = await Promise.all(ids.map(id => app.handle(
      new Request('http://localhost/user/' + id, { headers: { 'x-user': id } })
    )));
    await new Promise<void>(resolve => setImmediate(resolve));
    await app.decorator.log.shutdown();
    const rows = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(loggers.size).toBe(2);
    expect(rows).toHaveLength(2);
    for (const [i, id] of ids.entries()) {
      const traceId = responses[i]!.headers.get('x-blyp-trace-id');
      expect(traceId).toMatch(/^trace_[0-9a-f]{12}$/);
      expect(rows.find(row => row.traceId === traceId)).toMatchObject({
        groupId: '/user/' + id, routePath: '/user/' + id, auth: { actor: { id } },
      });
    }
  });

  it('keeps returned refusals when 2xx logging is sampled out and respects logErrors', async () => {
    for (const logErrors of [true, false]) {
      const seen: string[] = [];
      const plugin = createElysiaLogger({
        pretty: false, file: { enabled: false }, requestSampleRate: 0, logErrors,
      });
      const app = new Elysia().use(plugin)
        .get('/refused', () => new Response('no', { status: 429 }))
        .get('/ok', () => 'ok')
        .get('/thrown', () => { throw new Error('failed'); });
      const write = process.stdout.write;
      process.stdout.write = ((chunk: string | Uint8Array, done?: () => void) => {
        if (typeof done === 'function') done();
        seen.push(JSON.parse(String(chunk)).msg);
        return true;
      }) as typeof process.stdout.write;
      try {
        for (const path of ['/refused', '/ok', '/thrown']) {
          await app.handle(new Request('http://localhost' + path));
        }
        await new Promise<void>(resolve => setImmediate(resolve));
      } finally {
        process.stdout.write = write;
      }
      expect(seen).toHaveLength(logErrors ? 2 : 0);
      if (logErrors) {
        expect(seen.some(line => line.includes('429 /refused'))).toBe(true);
        expect(seen.some(line => line.includes('500 /thrown'))).toBe(true);
      }
    }
  });

  for (const [pretty, level, details] of [
    [true, 'info', 'full'], [false, 'info', 'full'], [false, 'debug', 'full'],
    [true, 'info', 'minimal'], [false, 'info', 'minimal'], [false, 'debug', 'minimal'],
  ] as const) {
    it(`shows redacted request and error props with files off (pretty=${pretty}, level=${level}, details=${details})`, async () => {
      const script = `
        import { createElysiaLogger } from './src/frameworks/elysia';
        const app = createElysiaLogger({
          pretty: ${pretty},
          level: '${level}',
          requestDetails: '${details}',
          logDir: process.env.LOG_DIR,
          file: { enabled: false },
          customProps: ({ request }) => ({
            requestId: request.headers.get('x-request-id'),
            user: { password: 'hidden-value' },
          }),
        });
        app.get('/ok', () => 'ok');
        app.get('/bad', ({ set }) => { set.status = 500; return 'bad'; });
        for (const name of ['ok', 'bad']) {
          await app.handle(new Request('http://localhost/' + name, {
            headers: { 'x-request-id': 'req-' + name, 'x-private': 'private-header' },
          }));
        }
      `;
      const proc = Bun.spawn([process.execPath, '-e', script], {
        cwd: path.resolve(import.meta.dir, '../..'),
        env: { ...process.env, LOG_DIR: tempDir },
        stdout: 'pipe',
        stderr: 'inherit',
      });
      const output = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(output).not.toMatch(/hidden-value|private-header|headers|stack|HTTP 500/);
      const lines = output.trim().split('\n');
      expect(lines).toHaveLength(2);
      for (const name of ['ok', 'bad']) {
        const line = lines.find(value => value.includes('/' + name))!;
        expect(line).toContain('req-' + name);
        expect(line).toContain('[REDACTED]');
        if (!pretty) {
          expect(JSON.parse(line).data).toEqual({ requestId: 'req-' + name, user: { password: '[REDACTED]' } });
        }
      }
      expect(fs.existsSync(path.join(tempDir, 'log.ndjson'))).toBe(false);
    });
  }

  it('matches console output with and without a file for minimal requests', async () => {
    const privateData = Object.freeze({ note: 'private', password: 'private' });
    const props = { requestId: 'id-123', nested: privateData, omitted: 'private', token: 'private' };
    for (const enabled of [true, false]) {
      for (const keys of [[], ['token'], ['requestId', 'nested', 'token']]) {
        const chunks: string[] = [];
        const write = process.stdout.write;
        process.stdout.write = ((chunk: string | Uint8Array, done?: () => void) => {
          if (typeof done === 'function') done();
          chunks.push(String(chunk));
          return true;
        }) as typeof process.stdout.write;
        try {
          const app = createElysiaLogger({
            pretty: false, logDir: tempDir, file: { enabled }, requestDetails: 'minimal',
            consoleCustomProps: keys, customProps: () => props,
            redact: { paths: ['nested.note'], patterns: [/123/] },
          });
          app.get('/123', () => 'ok');
          await app.handle(new Request('http://localhost/123'));
          await new Promise<void>(resolve => setImmediate(resolve));
          await app.decorator.log.shutdown();
        } finally {
          process.stdout.write = write;
        }
        const line = JSON.parse(chunks.join(''));
        expect(line.msg).toContain('200 /[REDACTED:pattern]');
        expect(line.data).toEqual(keys.length === 0 ? undefined : keys.length === 1
          ? { token: '[REDACTED]' }
          : { requestId: 'id-[REDACTED:pattern]', token: '[REDACTED]',
            nested: { note: '[REDACTED]', password: '[REDACTED]' } });
        expect(chunks.join('')).not.toContain('private');
      }
    }
    expect(privateData.note).toBe('private');
  });

  it('keeps minimal request logs redacted and limits console output to selected keys', async () => {
    const chunks: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array, done?: () => void) => {
      if (typeof done === 'function') done();
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const app = createElysiaLogger({
        pretty: false,
        logDir: tempDir,
        requestDetails: 'minimal',
        consoleCustomProps: ['requestId', 'password', 'headers'],
        customProps: ({ blypTraceId }) => ({ requestId: blypTraceId, team: 'file-only', password: 'private' }),
      });
      app.get('/ok', ({ log }: { log: typeof rootLogger }) => {
        log.info('manual');
        return 'ok';
      });
      app.get('/bad', ({ set }: Pick<ElysiaContext, 'set'>) => {
        set.status = 500;
        return 'bad';
      });
      for (const route of ['/ok', '/bad']) {
        await app.handle(new Request('http://localhost' + route, { headers: { 'x-other': 'unrelated' } }));
      }
      // Elysia runs its after-response hooks on the next turn.
      await new Promise<void>(resolve => setImmediate(resolve));
      await app.decorator.log.flush();
    } finally {
      process.stdout.write = write;
    }
    const records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(records.find(row => row.message === 'manual')?.caller).toBeString();
    const requests = records.filter(row => row.data);
    expect(requests).toHaveLength(2);
    for (const row of requests) {
      expect(row.caller).toBeUndefined();
      expect(row.data).toMatchObject({
        method: 'GET', statusCode: expect.any(Number), responseTime: expect.any(Number),
        team: 'file-only', requestId: row.traceId, password: '[REDACTED]',
      });
      expect(row.data).not.toHaveProperty('client');
      expect(row.data).not.toHaveProperty('headers');
    }
    const lines = chunks.join('').trim().split('\n').map(line => JSON.parse(line)).filter(line => line.data);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.data).toEqual({ requestId: expect.any(String), password: '[REDACTED]' });
    }
  });

  it('exposes a usable logger in route handlers and logs requests', async () => {
    const app = createElysiaLogger({
      logDir: tempDir,
      pretty: false,
      customProps: () => ({ framework: 'elysia' }),
    });

    app.get('/hello', ({ log }: { log: { info(message: string): void } }) => {
      log.info('elysia-route');
      return 'ok';
    });

    const response = await app.handle(new Request('http://localhost/hello'));
    await waitForFileFlush();

    expect(response.status).toBe(200);
    const records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    const requestRecord = records.find((record) => {
      const data = record.data as Record<string, unknown> | undefined;
      return data?.type === 'http_request' && data?.url === '/hello';
    });

    expect(records.some((record) => record.message === 'elysia-route')).toBe(true);
    expect(requestRecord?.message).not.toContain('\u001b[');
    expect((requestRecord?.data as Record<string, unknown>)?.framework).toBe('elysia');
  });

  it('supports ignorePaths and autoLogging flags', async () => {
    const app = createElysiaLogger({
      logDir: tempDir,
      pretty: false,
      ignorePaths: ['/health'],
    });

    app.get('/health', () => 'ok');
    await app.handle(new Request('http://localhost/health'));
    await waitForFileFlush();

    const records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    const ignored = records.find((record) => {
      const data = record.data as Record<string, unknown> | undefined;
      return data?.type === 'http_request' && data?.url === '/health';
    });

    expect(ignored).toBeUndefined();
  });

  it('logs error responses when enabled and skips them when disabled', async () => {
    const enabledApp = createElysiaLogger({
      logDir: tempDir,
      pretty: false,
    });

    enabledApp.get('/boom', ({ set }: Pick<ElysiaContext, 'set'>) => {
      set.status = 500;
      return 'fail';
    });

    await enabledApp.handle(new Request('http://localhost/boom'));
    await waitForFileFlush();

    let records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(
      records.some((record) => (record.data as Record<string, unknown>)?.type === 'http_error')
    ).toBe(true);

    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const disabledApp = createElysiaLogger({
      logDir: tempDir,
      pretty: false,
      logErrors: false,
    });

    disabledApp.get('/boom', ({ set }: Pick<ElysiaContext, 'set'>) => {
      set.status = 500;
      return 'fail';
    });

    await disabledApp.handle(new Request('http://localhost/boom'));
    await waitForFileFlush();

    records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(
      records.some((record) => (record.data as Record<string, unknown>)?.type === 'http_error')
    ).toBe(false);
  });

  it('ingests client logs and avoids duplicate HTTP request records for the ingestion path', async () => {
    const app = createElysiaLogger({
      logDir: tempDir,
      pretty: false,
    });

    const response = await app.handle(
      new Request('http://localhost/inngest', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify(createClientPayload()),
      })
    );
    await waitForFileFlush();

    expect(response.status).toBe(204);
    const records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    const clientRecord = records.find((record) => record.message === '[client] frontend rendered');
    const duplicateHttpRecord = records.find((record) => {
      const data = record.data as Record<string, unknown> | undefined;
      return data?.type === 'http_request' && data?.url === '/inngest';
    });

    expect(clientRecord).toBeDefined();
    expect(((clientRecord?.data as Record<string, unknown>)?.delivery as Record<string, unknown>)?.ip).toBe(
      '203.0.113.10'
    );
    expect(duplicateHttpRecord).toBeUndefined();
  });

  it('rejects invalid client logs and supports custom ingestion paths', async () => {
    const app = createElysiaLogger({
      logDir: tempDir,
      pretty: false,
      clientLogging: {
        path: '/client-ingest',
        validate: async (_ctx, payload) => payload.id !== 'blocked',
      },
    });

    const blocked = await app.handle(
      new Request('http://localhost/client-ingest', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify(createClientPayload({ id: 'blocked' })),
      })
    );
    const malformed = await app.handle(
      new Request('http://localhost/client-ingest', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({ nope: true }),
      })
    );

    expect(blocked.status).toBe(403);
    expect(malformed.status).toBe(400);
  });

  it('emits one structured request record and drops mixed root logger writes', async () => {
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    const app = createElysiaLogger({
      logDir: tempDir,
      pretty: false,
      customProps: () => ({ framework: 'elysia' }),
    });

    app.post('/structured', ({ log }: { log: { info(message: string): void } }) => {
      const structured = createStructuredLog<{
        userId: string;
      }>('checkout', { userId: 'user-1' });
      structured.set({ cartItems: 3 });
      structured.info('user logged in');
      log.info('scoped-allowed');
      rootLogger.info('root-ignored');
      structured.emit({ status: 200 });
      return 'ok';
    });

    const response = await app.handle(
      new Request('http://localhost/structured', {
        method: 'POST',
      })
    );
    await waitForFileFlush();

    expect(response.status).toBe(200);
    const records = readJsonLines(path.join(tempDir, 'log.ndjson'));
    const structuredRecord = records.find((record) => record.groupId === 'checkout');

    expect(structuredRecord?.method).toBe('POST');
    expect(structuredRecord?.path).toBe('/structured');
    expect(structuredRecord?.framework).toBe('elysia');
    expect(records.some((record) => record.message === 'scoped-allowed')).toBe(true);
    expect(records.some((record) => record.message === 'root-ignored')).toBe(false);
    expect(
      records.some((record) => (record.data as Record<string, unknown>)?.url === '/structured')
    ).toBe(false);
    expect(warnings).toHaveLength(1);
    console.warn = originalWarn;
  });
});
