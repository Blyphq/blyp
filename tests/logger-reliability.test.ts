import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Elysia } from 'elysia';
import { Hono } from 'hono';
import express from 'express';
import Fastify from 'fastify';
import { createExpressLogger } from '../src/frameworks/express';
import { createFastifyLogger } from '../src/frameworks/fastify';
import { createNextJsLogger } from '../src/frameworks/nextjs';
import { createStandaloneLogger } from '../src/frameworks/standalone';
import { listen } from './helpers/http';
import fs from 'node:fs';
import path from 'node:path';
import { readCustomProps } from '../src/shared/custom-props';
import { createElysiaLogger, getActiveRequestTraceId } from '../src/frameworks/elysia';
import { createHonoLogger } from '../src/frameworks/hono';
import { createWorkersLogger, initWorkersLogger } from '../src/frameworks/workers';
import { makeTempDir, readJsonLines, waitForFileFlush } from './helpers/fs';

describe('access log delivery', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir('blyp-delivery-');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const aot of [true, false]) {
    it('waits for the active handler and keeps its trace ID (aot=' + aot + ')', async () => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let activeId: string | undefined;
      const plugin = createElysiaLogger({ pretty: false, logDir: dir });
      const app = new Elysia({ aot }).use(plugin).get('/active', async () => {
        entered.resolve();
        await resume.promise;
        activeId = getActiveRequestTraceId();
        return 'ok';
      });
      const response = app.handle(new Request('http://localhost/active'));
      await entered.promise;
      const shutdown = plugin.decorator.log.shutdown();
      await new Promise<void>(resolve => setImmediate(resolve));
      resume.resolve();
      const id = (await response).headers.get('x-blyp-trace-id');
      expect(id).toBeString();
      expect(activeId).toBe(id ?? undefined);
      expect((await shutdown).status).toBe('delivered');
      expect(readJsonLines(path.join(dir, 'log.ndjson'))).toMatchObject([{ traceId: id }]);
    });

    it('drains matched and early Elysia refusals without a caller delay (aot=' + aot + ')', async () => {
      const plugin = createElysiaLogger({ pretty: false, logDir: dir });
      const app = new Elysia({ aot })
        .use(plugin)
        .onRequest(({ path }) => {
          if (path === '/early') return new Response('early', { status: 401 });
        })
        .get('/late', () => new Response('late', { status: 429 }));
      await Promise.all(['early', 'late'].map((p) => app.handle(new Request('http://localhost/' + p))));
      expect((await plugin.decorator.log.shutdown()).status).toBe('delivered');
      const rows = readJsonLines(path.join(dir, 'log.ndjson'));
      expect(rows.map((r) => (r.data as { statusCode: number }).statusCode).sort()).toEqual([401, 429]);
    });
  }

  for (const framework of ['Hono', 'Fastify', 'Express', 'Next.js', 'Elysia']) {
    it('samples before customProps and keeps actual HTTP fields in ' + framework, async () => {
      let calls = 0;
      const config = {
        logDir: dir,
        pretty: false,
        requestSampleRate: 0,
        customProps: () => {
          calls++;
          return {
            statusCode: 200,
            type: 'wrong',
            method: 'GET',
            url: '/wrong',
            responseTime: -1,
            requestId: 'ok',
          };
        },
      };
      if (framework === 'Hono') {
        const app = new Hono();
        app.use('*', createHonoLogger(config));
        app.get('/', (c) => c.text('ok'));
        app.post('/signin', (c) => c.text('no', 429));
        await app.request('/');
        await app.request('/signin', { method: 'POST' });
      } else if (framework === 'Express') {
        const app = express();
        app.use(createExpressLogger(config));
        app.get('/', (_req, res) => res.send('ok'));
        app.post('/signin', (_req, res) => res.status(429).send('no'));
        const server = await listen(app as unknown as Parameters<typeof listen>[0]);
        try {
          await (await fetch(server.baseUrl)).text();
          await (await fetch(server.baseUrl + '/signin', { method: 'POST' })).text();
        } finally {
          await server.close();
        }
      } else if (framework === 'Fastify') {
        const app = Fastify();
        await app.register(createFastifyLogger(config));
        app.get('/', async () => 'ok');
        app.post('/signin', async (_req, reply) => reply.code(429).send('no'));
        try {
          await app.inject({ url: '/', method: 'GET' });
          await app.inject({ url: '/signin', method: 'POST' });
        } finally {
          await app.close();
        }
      } else if (framework === 'Next.js') {
        const next = createNextJsLogger(config);
        const handler = next.withLogger(
          async (req) => new Response('ok', { status: req.method === 'GET' ? 200 : 429 }),
        );
        await handler(new Request('http://localhost/'), {});
        await handler(new Request('http://localhost/signin', { method: 'POST' }), {});
      } else {
        const plugin = createElysiaLogger(config);
        const app = new Elysia()
          .use(plugin)
          .get('/', () => 'ok')
          .post('/signin', () => new Response('no', { status: 429 }));
        await app.handle(new Request('http://localhost/'));
        await app.handle(new Request('http://localhost/signin', { method: 'POST' }));
        await plugin.decorator.log.shutdown();
      }
      await waitForFileFlush();
      const rows = readJsonLines(path.join(dir, 'log.ndjson'));
      expect(calls).toBe(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.data).toMatchObject({
        statusCode: 429,
        type: 'http_error',
        method: 'POST',
        url: '/signin',
        requestId: 'ok',
      });
      expect((rows[0]?.data as { responseTime: number }).responseTime).toBeGreaterThanOrEqual(0);
    });
  }

  it('isolates nested getters and preserves synchronous fields named then', () => {
    let called = false;
    const props = readCustomProps(() => ({ then() { called = true; }, requestId: 'ok' }), {});
    expect(props.requestId).toBe('ok');
    expect(called).toBe(false);
    expect(readCustomProps(() => ({ nested: { get value() { throw Error('failed'); } } }), {})).toEqual({});
  });

  it('retains HTTP records if a customProps callback throws', async () => {
    const app = new Hono();
    app.use(
      '*',
      createHonoLogger({
        logDir: dir,
        pretty: false,
        customProps: () => {
          throw Error('private hook details');
        },
      }),
    );
    app.get('/', (c) => c.text('no', 429));
    const res = await app.request('/');
    await waitForFileFlush();
    expect(res.status).toBe(429);
    const rows = readJsonLines(path.join(dir, 'log.ndjson'));
    expect(rows[0]?.data).toMatchObject({ statusCode: 429 });
    expect(JSON.stringify(rows)).not.toContain('private hook details');
  });

  it('protects Workers request fields and isolates customProps failures', () => {
    const request = new Request('https://example.test/a');
    try {
      initWorkersLogger({ customProps: () => ({ statusCode: 200, method: 'POST' }) });
      expect(createWorkersLogger(request).emit({ status: 429 })).toMatchObject({
        method: 'GET',
        statusCode: 429,
      });
      initWorkersLogger({
        customProps: () => {
          throw Error('failed');
        },
      });
      expect(createWorkersLogger(request).emit().statusCode).toBe(200);
    } finally {
      initWorkersLogger();
    }
  });

  it('times out a blocked console and shares its failure across concurrent flushes', async () => {
    const logger = createStandaloneLogger({ pretty: false, file: { enabled: false } });
    const write = process.stdout.write;
    let release: ((error?: Error) => void) | undefined;
    try {
      process.stdout.write = ((_chunk: string, callback: (error?: Error) => void) => {
        release = callback;
        return false;
      }) as typeof process.stdout.write;
      logger.info('held');
    } finally {
      process.stdout.write = write;
    }
    expect((await logger.flush({ timeoutMs: 10 }))?.status).toBe('timed_out');
    const pending = Promise.all([logger.flush(), logger.flush()]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release!(Error('unavailable'));
    expect((await pending).map((item) => item?.status)).toEqual(['failed', 'failed']);
    expect((await logger.shutdown())?.status).toBe('delivered');
  });

  for (const pretty of [false, true]) {
    it('waits for a paused stdout reader before forced exit (pretty=' + pretty + ')', async () => {
      const code = `
        import {createStandaloneLogger} from './src/frameworks/standalone';
        const logger = createStandaloneLogger({pretty: ${pretty}, file:{enabled:false}});
        const child = logger.child({worker:'1'});
        for(let i=0;i<4000;i++) child.info('event-' + i + '-' + 'x'.repeat(220));
        const status = await logger.shutdown();
        process.exit(status.status === 'delivered' ? 0 : 1);
      `;
      // Node leaves a child's pipe unread until the first listener. Bun.spawn
      // can prefetch it before the timer expires, hiding the shutdown race.
      const slowReader = `
        const {spawn} = require('node:child_process');
        const child = spawn(process.argv[1], ['-e', process.argv[2]], {stdio:['ignore','pipe','inherit']});
        setTimeout(()=>child.stdout.pipe(process.stdout), 350);
        child.on('close',code=>process.exitCode=code ?? 1);
      `;
      const child = Bun.spawn(['node', '-e', slowReader, process.execPath, code], {
        cwd: path.resolve(import.meta.dir, '..'),
        stdout: 'pipe',
        stderr: 'inherit',
      });
      const text = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(text.match(/event-\d+-/g)?.length).toBe(4000);
    });
  }
});
