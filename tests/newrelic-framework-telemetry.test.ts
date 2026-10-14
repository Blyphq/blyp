import { afterEach, describe, expect, it } from 'bun:test';
import express from 'express';
import Fastify from 'fastify';
import { Hono } from 'hono';
import { Elysia } from 'elysia';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { context, trace, ROOT_CONTEXT } from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { initializeNewRelicTelemetry } from '../src/connectors/newrelic/telemetry';
import { createExpressLogger } from '../src/frameworks/express';
import { createFastifyLogger } from '../src/frameworks/fastify';
import { createHonoLogger } from '../src/frameworks/hono';
import { createElysiaLogger } from '../src/frameworks/elysia';
import { createNextJsLogger } from '../src/frameworks/nextjs';
import { captureOtelContext } from '../src/frameworks/shared/otel-context';
import { resetConfigCache } from '../src/core/config';

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const clean of cleanup.splice(0).reverse()) await clean(); trace.disable(); context.disable(); resetConfigCache(); });
function setup() {
  resetConfigCache();
  const exporter = new InMemorySpanExporter(); const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }); provider.register();
  const telemetry = initializeNewRelicTelemetry({ serviceName: 'adapter-tests', telemetry: { traces: true, requestTracing: true, providerMode: 'external' }, tracerProvider: provider });
  cleanup.push(() => provider.shutdown()); cleanup.push(() => telemetry.shutdown());
  return { exporter, config: { pretty: false, file: { enabled: false }, clientLogging: false, autoLogging: false, connectors: { newrelic: { enabled: false, serviceName: 'adapter-tests' } } } };
}

describe('New Relic framework request instrumentation', () => {
  it('keeps Express handler context and emits one span even when logging is disabled', async () => {
    const { exporter, config } = setup(); const app = express(); app.use(createExpressLogger(config));
    app.get('/users/:id', async (_req, res) => { await Promise.resolve(); expect(captureOtelContext()).toBeDefined(); res.send('ok'); });
    const server = app.listen(0); cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address() as { port: number }; expect(await (await fetch(`http://localhost:${address.port}/users/123`)).text()).toBe('ok');
    expect(exporter.getFinishedSpans()).toHaveLength(1); expect(exporter.getFinishedSpans()[0]!.attributes['http.route']).toBe('/users/:id');
  });
  it('keeps Fastify callback-hook context through the handler and finishes once', async () => {
    const { exporter, config } = setup(); const app = Fastify(); cleanup.push(() => app.close()); await app.register(createFastifyLogger(config));
    app.get('/users/:id', async () => { await Promise.resolve(); expect(captureOtelContext()).toBeDefined(); return 'ok'; });
    expect((await app.inject({ method: 'GET', url: '/users/123' })).statusCode).toBe(200);
    expect(exporter.getFinishedSpans()).toHaveLength(1); expect(exporter.getFinishedSpans()[0]!.attributes['http.route']).toBe('/users/:id');
  });
  it('keeps Hono context and finishes after the response stream is consumed', async () => {
    const { exporter, config } = setup(); const app = new Hono(); app.use('*', createHonoLogger(config));
    app.get('/users/:id', async c => { await Promise.resolve(); expect(captureOtelContext()).toBeDefined(); return c.text('ok'); });
    const response = await app.request('/users/123'); expect(await response.text()).toBe('ok');
    expect(exporter.getFinishedSpans()).toHaveLength(1); expect(exporter.getFinishedSpans()[0]!.attributes['http.route']).toBe('/users/:id');
  });
  it('keeps Elysia context around its generated fetch handler', async () => {
    const { exporter, config } = setup(); const app = new Elysia().use(createElysiaLogger(config)).get('/users/:id', async () => { await Promise.resolve(); expect(captureOtelContext()).toBeDefined(); return 'ok'; });
    expect(await (await app.handle(new Request('http://localhost/users/123'))).text()).toBe('ok'); expect(exporter.getFinishedSpans()).toHaveLength(1);
  });
  it('keeps Next.js handler context and records a streamed error response', async () => {
    const { exporter, config } = setup(); const logger = createNextJsLogger(config);
    const handler = logger.withLogger(async () => { await Promise.resolve(); expect(captureOtelContext()).toBeDefined(); return new Response('failure', { status: 500 }); });
    const response = await handler(new Request('http://localhost/error'), {}); expect(await response.text()).toBe('failure');
    expect(exporter.getFinishedSpans()).toHaveLength(1); expect(exporter.getFinishedSpans()[0]!.status.code).toBe(2);
  });
});

describe('External providers in hook-based frameworks', () => {
  it('binds Nitro downstream logs and native child spans while preserving application context operations', async () => {
    const original = { active: context.active, with: context.with, bind: context.bind };
    const { exporter, config } = setup();
    const { createNitroLogger } = await import('../src/frameworks/nitro');
    const factory = createNitroLogger(config);
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    await factory.plugin({ hooks: { hook(name, callback) { hooks.set(name, callback); } } });
    const baggageKey = (await import('@opentelemetry/api')).createContextKey('application.baggage');
    await Promise.all(['first', 'second'].map(name => context.with(ROOT_CONTEXT, async () => {
      const event = { request: new Request(`http://localhost/${name}`), context: {}, node: { res: { statusCode: 200 } } };
      await hooks.get('request')!(event);
      const requestContext = captureOtelContext();
      expect(requestContext).toBeDefined();
      const record = (await import('../src/core/log-record')).buildRecord('info', name, [], {});
      expect(record.otelContext).toEqual(requestContext);
      trace.getTracer('application').startActiveSpan(`child-${name}`, span => {
        expect(span.spanContext().traceId).toBe(requestContext!.traceId);
        expect(captureOtelContext()!.spanId).toBe(span.spanContext().spanId);
        span.end();
      });
      context.with(context.active().setValue(baggageKey, 'kept'), () => expect(context.active().getValue(baggageKey)).toBe('kept'));
      await hooks.get('afterResponse')!(event);
    })));
    const spans = exporter.getFinishedSpans();
    expect(spans.filter(span => span.kind === 1)).toHaveLength(2);
    expect(spans.filter(span => span.name.startsWith('child-'))).toHaveLength(2);
    expect(new Set(spans.filter(span => span.kind === 1).map(span => span.spanContext().traceId)).size).toBe(2);
    // Closing the Blyp runtime restores the API operations, but leaves the provider live.
    await cleanup.pop()!();
    expect(context.active).toBe(original.active); expect(context.with).toBe(original.with); expect(context.bind).toBe(original.bind);
    trace.getTracer('application').startSpan('after-blyp').end();
    expect(exporter.getFinishedSpans().at(-1)!.name).toBe('after-blyp');
  });
  it('binds SolidStart downstream execution with an external provider', async () => {
    const { exporter, config } = setup();
    const { createSolidStartLogger } = await import('../src/frameworks/solid-start');
    const factory = createSolidStartLogger(config);
    await context.with(ROOT_CONTEXT, async () => {
      const event = { request: new Request('http://localhost/solid'), response: { status: 200, headers: new Headers() }, locals: {}, nativeEvent: {} };
      await factory.middleware.onRequest(event);
      const parent = captureOtelContext(); expect(parent).toBeDefined();
      trace.getTracer('application').startActiveSpan('solid-child', span => { expect(span.spanContext().traceId).toBe(parent!.traceId); span.end(); });
      await factory.middleware.onBeforeResponse(event);
    });
    expect(exporter.getFinishedSpans()).toHaveLength(2);
  });
});

describe('External Farm.js provider context', () => {
  it('binds the Farm.js request session and its native child spans', async () => {
    const { exporter, config } = setup();
    const { PluginManager } = await import('@farm.js/core');
    const { blypPlugin } = await import('../src/frameworks/farmjs');
    const manager = new PluginManager({ config: {}, isDev: false, isProd: true });
    manager.addPlugin(blypPlugin({ ...config, telemetry: false }));
    cleanup.push(() => manager.closeRuntime('test'));
    await manager.setupPlugins(); await manager.startRuntime();
    const request = new Request('http://localhost/farm');
    const key = Symbol.for('@farm.js/core/request-storage');
    const requests = (globalThis as typeof globalThis & { [key]: AsyncLocalStorage<Request> })[key];
    const detached = context.bind(ROOT_CONTEXT, () => expect(captureOtelContext()).toBeUndefined());
    await context.with(ROOT_CONTEXT, () => requests.run(request, async () => {
      const session = await manager.beginRuntimeRequest(request, { kind: 'page', route: { pathname: '/farm', pattern: '/farm' } });
      const parent = captureOtelContext(); expect(parent).toBeDefined();
      context.with(ROOT_CONTEXT, () => expect(captureOtelContext()).toBeUndefined());
      context.bind(ROOT_CONTEXT, () => expect(captureOtelContext()).toBeUndefined())();
      detached();
      expect(captureOtelContext()).toEqual(parent);
      trace.getTracer('application').startActiveSpan('farm-child', span => { expect(span.spanContext().traceId).toBe(parent!.traceId); span.end(); });
      await manager.endRuntimeRequest(session, new Response('ok'));
      expect(captureOtelContext()).toBeUndefined();
    }));
    expect(exporter.getFinishedSpans()).toHaveLength(2);
  });
  it('uses Farm.js current-request storage across async hooks without an existing application span', async () => {
    const { exporter, config } = setup();
    const { PluginManager } = await import('@farm.js/core');
    const { blypPlugin } = await import('../src/frameworks/farmjs');
    const manager = new PluginManager({ config: {}, isDev: false, isProd: true });
    manager.addPlugin(blypPlugin({ ...config, telemetry: false }));
    cleanup.push(() => manager.closeRuntime('test'));
    await manager.setupPlugins(); await manager.startRuntime();
    // Simulate Farm's renderer boundary using the storage its public request
    // getter reads. Production code uses only getCurrentRequest(), not this key.
    const key = Symbol.for('@farm.js/core/request-storage');
    const requests = (globalThis as typeof globalThis & { [key]: AsyncLocalStorage<Request> })[key];
    await Promise.all(['a', 'b'].map(name => {
      const request = new Request(`http://localhost/farm/${name}`);
      return requests.run(request, async () => {
        const session = await manager.beginRuntimeRequest(request, { kind: 'page' });
        await Promise.resolve();
        const parent = captureOtelContext(); expect(parent).toBeDefined();
        trace.getTracer('application').startActiveSpan(`native-${name}`, span => {
          expect(span.spanContext().traceId).toBe(parent!.traceId);
          expect(captureOtelContext()!.spanId).toBe(span.spanContext().spanId);
          span.end();
        });
        await manager.endRuntimeRequest(session, new Response('ok'));
        expect(captureOtelContext()).toBeUndefined();
      });
    }));
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(4);
    expect(new Set(spans.filter(span => span.kind === 1).map(span => span.spanContext().traceId)).size).toBe(2);
  });
});
