import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it, setDefaultTimeout } from 'bun:test';

const repoRoot = path.resolve(import.meta.dir, '..');
const rootDeclarationPath = path.join(repoRoot, 'dist/index.d.ts');
const elysiaLoggerDeclarationPath = path.join(repoRoot, 'dist/frameworks/elysia/logger.d.ts');
const hyperLoggerDeclarationPath = path.join(repoRoot, 'dist/frameworks/hyperjs/index.d.ts');
const typescriptBinPath = path.join(repoRoot, 'node_modules/.bin/tsc');
let typesBuilt = false;

setDefaultTimeout(60_000);

function ensureTypeDeclarations(): void {
  if (typesBuilt) {
    return;
  }

  if ([rootDeclarationPath, elysiaLoggerDeclarationPath, hyperLoggerDeclarationPath].every(file => fs.existsSync(file))) {
    typesBuilt = true;
    return;
  }

  const result = spawnSync('bun', ['run', 'build:types'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  if (result.status !== 0) {
    throw new Error(
      `Failed to build type declarations for package surface tests.\n${result.stderr || result.stdout}`
    );
  }

  typesBuilt = true;
}

function readPackageJson(): {
  types?: string;
  files?: string[];
  exports?: Record<string, { types?: string; import?: string; require?: string }>;
  typesVersions?: Record<string, unknown>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  dependencies?: Record<string, string>;
} {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
}

function compileFixture(source: string): ReturnType<typeof spawnSync> {
  ensureTypeDeclarations();

  const tempDir = fs.mkdtempSync(path.join(repoRoot, '.tmp-config-types-'));
  const fixturePath = path.join(tempDir, 'index.ts');
  const tsconfigPath = path.join(tempDir, 'tsconfig.json');
  const packageDir = path.join(tempDir, 'node_modules', '@blyp', 'core');

  fs.mkdirSync(path.dirname(packageDir), { recursive: true });
  fs.symlinkSync(repoRoot, packageDir, 'dir');

  fs.writeFileSync(fixturePath, source);
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['./index.ts'],
    }, null, 2)
  );

  try {
    return spawnSync(typescriptBinPath, ['--project', tsconfigPath, '--pretty', 'false'], {
      cwd: tempDir,
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('package surface', () => {
  it('publishes dist directly and removes shim directories', () => {
    const packageJson = readPackageJson();

    expect(packageJson.types).toBe('./dist/index.d.ts');
    expect(packageJson.files).toEqual(['dist', 'README.md', 'STABILITY.md', 'docs/connectors', 'RELEASE_NOTES.md', 'LICENSE']);
    expect(fs.readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8')).toContain('MIT License');
    expect(fs.existsSync(path.join(repoRoot, 'exports'))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'types'))).toBe(false);
  });

  it('keeps a typesVersions fallback for legacy TypeScript module resolution', () => {
    const packageJson = readPackageJson();

    expect(packageJson.typesVersions).toEqual({
      '*': {
        standalone: ['dist/frameworks/standalone/index.d.ts'],
        'better-auth': ['dist/better-auth/index.d.ts'],
        clerk: ['dist/clerk/index.d.ts'],
        workos: ['dist/workos/index.d.ts'],
        elysia: ['dist/frameworks/elysia/index.d.ts'],
        hono: ['dist/frameworks/hono/index.d.ts'],
        hyperjs: ['dist/frameworks/hyperjs/index.d.ts'],
        express: ['dist/frameworks/express/index.d.ts'],
        fastify: ['dist/frameworks/fastify/index.d.ts'],
        nestjs: ['dist/frameworks/nestjs/index.d.ts'],
        nextjs: ['dist/frameworks/nextjs/index.d.ts'],
        farmjs: ['dist/frameworks/farmjs/index.d.ts'],
        'react-router': ['dist/frameworks/react-router/index.d.ts'],
        'tanstack-start': ['dist/frameworks/tanstack-start/index.d.ts'],
        'solid-start': ['dist/frameworks/solid-start/index.d.ts'],
        sveltekit: ['dist/frameworks/sveltekit/index.d.ts'],
        astro: ['dist/frameworks/astro/index.d.ts'],
        nitro: ['dist/frameworks/nitro/index.d.ts'],
        nuxt: ['dist/frameworks/nuxt/index.d.ts'],
        'ai/vercel': ['dist/ai/vercel/index.d.ts'],
        'ai/better-agent': ['dist/ai/better-agent/index.d.ts'],
        'ai/eve': ['dist/ai/eve/index.d.ts'],
        'ai/cloudflare': ['dist/ai/cloudflare/index.d.ts'],
        'ai/openai': ['dist/ai/openai/index.d.ts'],
        'ai/anthropic': ['dist/ai/anthropic/index.d.ts'],
        'ai/shared': ['dist/ai/shared/index.d.ts'],
        'ai/fetch': ['dist/ai/shared/fetch.d.ts'],
        client: ['dist/frameworks/client/index.d.ts'],
        expo: ['dist/frameworks/expo/index.d.ts'],
        database: ['dist/database/index.d.ts'],
        s3: ['dist/s3/index.d.ts'],
        http: ['dist/connectors/http/index.d.ts'],
        cloud: ['dist/connectors/cloud/index.d.ts'],
        betterstack: ['dist/connectors/betterstack/index.d.ts'],
        databuddy: ['dist/connectors/databuddy/index.d.ts'],
        posthog: ['dist/connectors/posthog/index.d.ts'],
        otlp: ['dist/connectors/otlp/index.d.ts'],
        newrelic: ['dist/connectors/newrelic/index.d.ts'],
        'newrelic/telemetry': ['dist/connectors/newrelic/telemetry.d.ts'],
        'newrelic/api': ['dist/connectors/newrelic/api.d.ts'],
        'newrelic/http': ['dist/connectors/newrelic/http.d.ts'],
        'newrelic/browser': ['dist/connectors/newrelic/browser.d.ts'],
        'newrelic/mobile': ['dist/connectors/newrelic/mobile.d.ts'],
        sentry: ['dist/connectors/sentry/index.d.ts'],
        workers: ['dist/frameworks/workers/index.d.ts'],
        convex: ['dist/frameworks/convex/index.d.ts'],
        config: ['dist/config.d.ts'],
      },
    });
  });

  it('points package exports directly at built dist files', () => {
    const packageJson = readPackageJson();
    const expectedExports: Record<string, { types: string; import: string; require: string }> = {
      './ai/cloudflare': {
        types: './dist/ai/cloudflare/index.d.ts',
        import: './dist/ai/cloudflare.mjs',
        require: './dist/ai/cloudflare.js',
      },
      '.': {
        types: './dist/index.d.ts',
        import: './dist/index.mjs',
        require: './dist/index.js',
      },
      './standalone': {
        types: './dist/frameworks/standalone/index.d.ts',
        import: './dist/standalone.mjs',
        require: './dist/standalone.js',
      },
      './better-auth': {
        types: './dist/better-auth/index.d.ts',
        import: './dist/better-auth.mjs',
        require: './dist/better-auth.js',
      },
      './clerk': {
        types: './dist/clerk/index.d.ts',
        import: './dist/clerk.mjs',
        require: './dist/clerk.js',
      },
      './workos': {
        types: './dist/workos/index.d.ts',
        import: './dist/workos.mjs',
        require: './dist/workos.js',
      },
      './elysia': {
        types: './dist/frameworks/elysia/index.d.ts',
        import: './dist/elysia.mjs',
        require: './dist/elysia.js',
      },
      './hono': {
        types: './dist/frameworks/hono/index.d.ts',
        import: './dist/hono.mjs',
        require: './dist/hono.js',
      },
      './hyperjs': {
        types: './dist/frameworks/hyperjs/index.d.ts',
        import: './dist/hyperjs.mjs',
        require: './dist/hyperjs.js',
      },
      './express': {
        types: './dist/frameworks/express/index.d.ts',
        import: './dist/express.mjs',
        require: './dist/express.js',
      },
      './fastify': {
        types: './dist/frameworks/fastify/index.d.ts',
        import: './dist/fastify.mjs',
        require: './dist/fastify.js',
      },
      './nestjs': {
        types: './dist/frameworks/nestjs/index.d.ts',
        import: './dist/nestjs.mjs',
        require: './dist/nestjs.js',
      },
      './nextjs': {
        types: './dist/frameworks/nextjs/index.d.ts',
        import: './dist/nextjs.mjs',
        require: './dist/nextjs.js',
      },
      './farmjs': {
        types: './dist/frameworks/farmjs/index.d.ts',
        import: './dist/farmjs.mjs',
        require: './dist/farmjs.js',
      },
      './react-router': {
        types: './dist/frameworks/react-router/index.d.ts',
        import: './dist/react-router.mjs',
        require: './dist/react-router.js',
      },
      './tanstack-start': {
        types: './dist/frameworks/tanstack-start/index.d.ts',
        import: './dist/tanstack-start.mjs',
        require: './dist/tanstack-start.js',
      },
      './solid-start': {
        types: './dist/frameworks/solid-start/index.d.ts',
        import: './dist/solid-start.mjs',
        require: './dist/solid-start.js',
      },
      './sveltekit': {
        types: './dist/frameworks/sveltekit/index.d.ts',
        import: './dist/sveltekit.mjs',
        require: './dist/sveltekit.js',
      },
      './astro': {
        types: './dist/frameworks/astro/index.d.ts',
        import: './dist/astro.mjs',
        require: './dist/astro.js',
      },
      './nitro': {
        types: './dist/frameworks/nitro/index.d.ts',
        import: './dist/nitro.mjs',
        require: './dist/nitro.js',
      },
      './nuxt': {
        types: './dist/frameworks/nuxt/index.d.ts',
        import: './dist/nuxt.mjs',
        require: './dist/nuxt.js',
      },
      './ai/vercel': {
        types: './dist/ai/vercel/index.d.ts',
        import: './dist/ai/vercel.mjs',
        require: './dist/ai/vercel.js',
      },
      './ai/better-agent': {
        types: './dist/ai/better-agent/index.d.ts',
        import: './dist/ai/better-agent.mjs',
        require: './dist/ai/better-agent.js',
      },
      './ai/eve': {
        types: './dist/ai/eve/index.d.ts',
        import: './dist/ai/eve.mjs',
        require: './dist/ai/eve.js',
      },
      './ai/openai': {
        types: './dist/ai/openai/index.d.ts',
        import: './dist/ai/openai.mjs',
        require: './dist/ai/openai.js',
      },
      './ai/anthropic': {
        types: './dist/ai/anthropic/index.d.ts',
        import: './dist/ai/anthropic.mjs',
        require: './dist/ai/anthropic.js',
      },
      './ai/shared': {
        types: './dist/ai/shared/index.d.ts',
        import: './dist/ai/shared.mjs',
        require: './dist/ai/shared.js',
      },
      './ai/fetch': {
        types: './dist/ai/shared/fetch.d.ts',
        import: './dist/ai/fetch.mjs',
        require: './dist/ai/fetch.js',
      },
      './client': {
        types: './dist/frameworks/client/index.d.ts',
        import: './dist/client.mjs',
        require: './dist/client.js',
      },
      './expo': {
        types: './dist/frameworks/expo/index.d.ts',
        import: './dist/expo.mjs',
        require: './dist/expo.js',
      },
      './s3': { types: './dist/s3/index.d.ts', import: './dist/s3.mjs', require: './dist/s3.js' },
      './database': {
        types: './dist/database/index.d.ts',
        import: './dist/database.mjs',
        require: './dist/database.js',
      },
      './http': {
        types: './dist/connectors/http/index.d.ts',
        import: './dist/connectors/http.mjs',
        require: './dist/connectors/http.js',
      },
      './cloud': {
        types: './dist/connectors/cloud/index.d.ts',
        import: './dist/connectors/cloud.mjs',
        require: './dist/connectors/cloud.js',
      },
      './betterstack': {
        types: './dist/connectors/betterstack/index.d.ts',
        import: './dist/connectors/betterstack.mjs',
        require: './dist/connectors/betterstack.js',
      },
      './databuddy': {
        types: './dist/connectors/databuddy/index.d.ts',
        import: './dist/connectors/databuddy.mjs',
        require: './dist/connectors/databuddy.js',
      },
      './posthog': {
        types: './dist/connectors/posthog/index.d.ts',
        import: './dist/connectors/posthog.mjs',
        require: './dist/connectors/posthog.js',
      },
      './newrelic/telemetry': { types: './dist/connectors/newrelic/telemetry.d.ts', import: './dist/connectors/newrelic/telemetry.mjs', require: './dist/connectors/newrelic/telemetry.js' },
      './newrelic/api': { types: './dist/connectors/newrelic/api.d.ts', import: './dist/connectors/newrelic/api.mjs', require: './dist/connectors/newrelic/api.js' },
      './newrelic/http': { types: './dist/connectors/newrelic/http.d.ts', import: './dist/connectors/newrelic/http.mjs', require: './dist/connectors/newrelic/http.js' },
      './newrelic/browser': { types: './dist/connectors/newrelic/browser.d.ts', import: './dist/connectors/newrelic/browser.mjs', require: './dist/connectors/newrelic/browser.js' },
      './newrelic/mobile': { types: './dist/connectors/newrelic/mobile.d.ts', import: './dist/connectors/newrelic/mobile.mjs', require: './dist/connectors/newrelic/mobile.js' },
      './newrelic': {
        types: './dist/connectors/newrelic/index.d.ts',
        import: './dist/connectors/newrelic.mjs',
        require: './dist/connectors/newrelic.js',
      },
      './otlp': {
        types: './dist/connectors/otlp/index.d.ts',
        import: './dist/connectors/otlp.mjs',
        require: './dist/connectors/otlp.js',
      },
      './sentry': {
        types: './dist/connectors/sentry/index.d.ts',
        import: './dist/connectors/sentry.mjs',
        require: './dist/connectors/sentry.js',
      },
      './workers': {
        types: './dist/frameworks/workers/index.d.ts',
        import: './dist/workers.mjs',
        require: './dist/workers.js',
      },
      './convex': {
        types: './dist/frameworks/convex/index.d.ts',
        import: './dist/convex.mjs',
        require: './dist/convex.js',
      },
      './config': {
        types: './dist/config.d.ts',
        import: './dist/config.mjs',
        require: './dist/config.js',
      },
    };

    expect(packageJson.exports).toEqual(expectedExports);
    expect(packageJson.exports?.['./connectors/posthog']).toBeUndefined();
    expect(packageJson.exports?.['./connectors/sentry']).toBeUndefined();
  });

  it('keeps the Elysia declaration surface opaque to avoid duplicate framework type instances', () => {
    ensureTypeDeclarations();

    const elysiaLoggerDeclaration = fs.readFileSync(elysiaLoggerDeclarationPath, 'utf8');

    expect(elysiaLoggerDeclaration).toContain(
      'export declare function createElysiaLogger(config?: ElysiaLoggerConfig): ElysiaLoggerPlugin;'
    );
    expect(elysiaLoggerDeclaration).not.toContain("import { Elysia } from 'elysia';");
  });

  it('exports the root config authoring helpers in the declaration surface', () => {
    ensureTypeDeclarations();

    const rootDeclaration = fs.readFileSync(rootDeclarationPath, 'utf8');

    expect(rootDeclaration).toContain('defineConfig');
    expect(rootDeclaration).toContain('BlypUserConfig');
  });

  it('allows valid typed blyp.config authoring through the published declarations', () => {
    const result = compileFixture(`
      import { defineConfig } from '@blyp/core';
      import type { BlypUserConfig } from '@blyp/core';

      export default defineConfig({
        level: 'info',
        file: {
          rotation: {
            maxArchives: 3,
          },
        },
        connectors: {
          posthog: {
            enabled: true,
            mode: 'auto',
          },
        },
      });

      const alternative = {
        destination: 'file',
        clientLogging: {
          path: '/ingest',
        },
      } satisfies BlypUserConfig;

      alternative;
    `);

    expect(result.status).toBe(0);
  });

  it('exposes SolidStart locals augmentation through the published declarations', () => {
    const result = compileFixture(`
      import type { BlypLogger } from '@blyp/core';
      import type { SolidStartLoggerFactory } from '@blyp/core/solid-start';

      const loggerFactory = null as unknown as SolidStartLoggerFactory;
      loggerFactory;

      const locals = {} as App.RequestEventLocals;
      const maybeLogger: BlypLogger | undefined = locals.blypLog;
      const maybeTraceId: string | undefined = locals.blypTraceId;

      maybeLogger;
      maybeTraceId;
    `);

    expect(result.status).toBe(0);
  });

  it('publishes Better Auth integration types through the subpath export', () => {
    const result = compileFixture(`
      import { blyp, blypClient, identifyUser } from '@blyp/core/better-auth';
      import { createNextJsLogger } from '@blyp/core/nextjs';
      import type { BetterAuthIntegrationConfig } from '@blyp/core/better-auth';

      const auth = {
        api: {
          async getSession(input: { headers: Headers | Record<string, unknown> }) {
            return input;
          },
        },
      };

      const config: BetterAuthIntegrationConfig<{ request: Request }> = {
        betterAuth: auth,
      };

      createNextJsLogger({
        auth: config,
      });

      blyp();
      blypClient();
      identifyUser({
        authProvider: 'better-auth',
        authActorId: 'user_1',
      });
    `);

    expect(result.status).toBe(0);
  });

  it('publishes Clerk integration types through the subpath export', () => {
    const result = compileFixture(`
      import { clerk, createClerkClientLogger, identifyUser } from '@blyp/core/clerk';
      import { createNextJsLogger } from '@blyp/core/nextjs';
      import type {
        ClerkBackendClientLike,
        ClerkIntegrationConfig,
      } from '@blyp/core/clerk';

      const clerkClient: ClerkBackendClientLike = {
        async authenticateRequest() {
          return {
            toAuth() {
              return {
                userId: 'user_1',
                sessionId: 'sess_1',
              };
            },
          };
        },
      };

      const auth: ClerkIntegrationConfig<{ request: Request }> = clerk({
        clerkClient,
        secretKey: 'sk_test',
        publishableKey: 'pk_test',
        authorizedParties: ['https://example.com'],
        authenticateRequestOptions: ({ source }) => ({
          acceptsToken: source === 'client_ingestion' ? 'any' : 'session_token',
        }),
      });

      createNextJsLogger({
        auth: {
          clerk: auth,
        },
      });

      createClerkClientLogger({
        endpoint: '/blyp/log',
      });

      identifyUser({
        authProvider: 'clerk',
        authActorId: 'user_1',
        authActorKind: 'user',
      });
    `);

    expect(result.status).toBe(0);
  });

  it('types the Hyper plugin without a dependency on an app-local @hyper/core alias', () => {
    const result = compileFixture(`
      import {
        createLogger, createHyperLogger, type HyperLoggerContext, type HyperLoggerConfig,
      } from '@blyp/core/hyperjs';

      interface Route {
        method: 'GET';
        path: string;
        handler(input: { req: Request; ctx: HyperLoggerContext }): Response;
      }

      const config: HyperLoggerConfig = {
        customProps: ({ req, route }) => ({ method: req.method, template: route?.path }),
      };
      const plugin: ReturnType<typeof createHyperLogger> = createLogger(config);
      const transform: (route: Route) => Route = plugin.transformRoute;
      transform({
        method: 'GET',
        path: '/orders',
        handler({ ctx }) {
          ctx.blypLog.info('orders');
          return new Response(ctx.blypTraceId);
        },
      });
    `);

    expect(result.status).toBe(0);
  });

  it('publishes the typed Farm.js plugin and request-aware logger', () => {
    const result = compileFixture(`
      import { defineConfig } from '@farm.js/core';
      import {
        blypPlugin,
        logger,
        type FarmJsLoggerContext,
      } from '@blyp/core/farmjs';

      const plugin = blypPlugin({
        traceHeader: 'x-app-trace-id',
        customProps(ctx: FarmJsLoggerContext) {
          return {
            kind: ctx.kind,
            route: ctx.route?.pattern,
          };
        },
        telemetry: {
          events: ['server.ready', 'build.error'],
          browser: {
            sampleRate: 0.25,
            connector: { type: 'otlp', name: 'browser' },
          },
        },
      });

      logger.child({ feature: 'catalog' }).info('loaded');

      export default defineConfig({
        plugins: [plugin],
      });
    `);

    expect(result.status).toBe(0);
  });

  it('publishes the Convex isolate logger through the subpath export', () => {
    const result = compileFixture(`
      import {
        logger,
        createConvexLogger,
        configureConvexLogger,
        defineConfig,
      } from '@blyp/core/convex';
      import { defineConfig as defineIsolateConfig } from '@blyp/core/config';

      const shared = defineIsolateConfig({
        destination: 'file',
        connectors: {
          otlp: [{
            name: 'axiom',
            endpoint: 'https://api.axiom.co/v1/logs',
            auth: 'Bearer axiom',
          }],
        },
      });

      configureConvexLogger(shared);
      defineConfig(shared);

      configureConvexLogger({
        serviceName: 'api',
        posthog: { projectKey: 'phc_test' },
        axiom: { token: 'axiom', dataset: 'convex' },
        betterstack: {
          sourceToken: 'src',
          ingestingHost: 'https://in.logs.betterstack.com',
        },
        sentry: { dsn: 'https://public@o1.ingest.sentry.io/1' },
        databuddy: { apiKey: 'db', websiteId: 'site' },
        http: [{ name: 'webhook', endpoint: 'https://hooks.example/logs' }],
      });

      const billing = createConvexLogger({
        serviceName: 'billing',
        function: 'billing:charge',
      });

      logger.info('started');
      billing.child({ requestId: 'req_1' }).info('charged');

      const handler = logger.wrap(async (
        ctx: { runQuery: () => Promise<null>; runMutation: () => Promise<null> },
        args: { id: string }
      ) => {
        logger.bind(ctx).info('wrapped', args);
        return args.id;
      });

      handler;
    `);

    expect(result.status).toBe(0);
  });

  it('supports the expanded New Relic entrypoints and credential types', () => {
    const result = compileFixture(`
      import { newRelicConfigFromEnv, type NewRelicConnectorConfig } from '@blyp/core/config';
      import { createNewRelicHttpClient } from '@blyp/core/newrelic/http';
      import { createNewRelicApiClient } from '@blyp/core/newrelic/api';
      import { initializeNewRelicTelemetry } from '@blyp/core/newrelic/telemetry';
      import { attachNewRelicBrowser, createNewRelicBrowserLogger } from '@blyp/core/newrelic/browser';
      import { attachNewRelicMobile } from '@blyp/core/newrelic/mobile';
      import { createStructuredNewRelicLogger } from '@blyp/core/newrelic';
      import { createStructuredNewRelicLogger as createRootStructuredLogger } from '@blyp/core';
      const config: NewRelicConnectorConfig = { enabled: true, licenseKey: 'ingest', accountId: '123', region: 'jp', events: { enabled: true }, telemetry: { traces: true } };
      newRelicConfigFromEnv({ NEW_RELIC_ENABLED: 'true' });
      const structured = createStructuredNewRelicLogger('operation', { started: true }).set({ outcome: 'ok' }).info('event');
      structured.emit(); structured.flush(); structured.shutdown();
      createRootStructuredLogger('root-operation').shutdown();
      const http = createNewRelicHttpClient(config);
      http.recordMetric({ type: 'count', name: 'requests', value: 1, intervalMs: 1000 });
      // @ts-expect-error counts require an interval
      http.recordMetric({ type: 'count', name: 'requests', value: 1 });
      // @ts-expect-error account API requires a user key
      createNewRelicApiClient({ licenseKey: 'ingest', accountId: 123 });
      createNewRelicApiClient({ userApiKey: 'user', accountId: 123 }).listAccounts();
      initializeNewRelicTelemetry(config).withSpan('operation', () => 1);
      createNewRelicBrowserLogger({ bridge: attachNewRelicBrowser({ log(message, options) {} }) }).info('hello');
      attachNewRelicMobile({ logAttributes(attributes) {} }).flush();
    `);
    if (result.status !== 0) throw new Error(String(result.stdout || result.stderr));
    expect(result.status).toBe(0);
  });

  it('supports the published New Relic config and logger APIs', () => {
    const result = compileFixture(`
      import { defineConfig, type NewRelicConnectorConfig } from '@blyp/core';
      import { createNewRelicLogger, createStructuredNewRelicLogger } from '@blyp/core/newrelic';
      import { createClientLogger } from '@blyp/core/client';
      const newrelic: NewRelicConnectorConfig = {
        enabled: true, licenseKey: 'test', region: 'eu', serviceName: 'api',
      };
      defineConfig({ connectors: { newrelic } });
      createNewRelicLogger({ connectors: { newrelic } }).child({ tenant: '1' }).info('ready');
      createStructuredNewRelicLogger('checkout', { total: 10 }).emit();
      createClientLogger({ connector: 'newrelic' });
      // @ts-expect-error only supported account regions
      defineConfig({ connectors: { newrelic: { region: 'asia' } } });
    `);
    if (result.status !== 0) throw new Error(String(result.stdout || result.stderr));
    expect(result.status).toBe(0);
  });

  it('rejects invalid typed blyp.config authoring through the published declarations', () => {
    const result = compileFixture(`
      import { defineConfig } from '@blyp/core';

      defineConfig({
        // @ts-expect-error misspelled config keys should fail
        levle: 'info',
      });

      defineConfig({
        // @ts-expect-error unsupported destination literals should fail
        destination: 'stdout',
      });
    `);

    expect(result.status).toBe(0);
  });

  it('declares framework and connector integrations as optional peers', () => {
    const packageJson = readPackageJson();

    const optionalPeers = [
      '@aws-sdk/client-s3',
      '@farm.js/core',
      '@clerk/backend',
      '@better-agent/core',
      'eve',
      'agents',
      'better-auth',
      'convex',
      '@databuddy/sdk',
      '@logtail/node',
      '@nestjs/common',
      '@nestjs/core',
      '@nestjs/platform-express',
      '@nestjs/platform-fastify',
      '@opentelemetry/api-logs',
      '@opentelemetry/exporter-logs-otlp-http',
      '@opentelemetry/resources',
      '@opentelemetry/sdk-logs',
      '@prisma/client',
      '@sentry/node',
      '@solidjs/start',
      '@sveltejs/kit',
      '@tanstack/react-start',
      'ai',
      'astro',
      'drizzle-orm',
      'elysia',
      'express',
      'fastify',
      'hono',
      'next',
      'nitropack',
      'nuxt',
      'posthog-node',
      'react-router',
      'rxjs',
      '@workos-inc/node',
    ] as const;

    for (const dependency of optionalPeers) {
      expect(packageJson.peerDependencies?.[dependency]).toBeDefined();
      expect(packageJson.peerDependenciesMeta?.[dependency]?.optional).toBe(true);
    }

    expect(packageJson.peerDependencies?.agents).toBe('~0.30.0');
    expect(packageJson.peerDependencies?.['@databuddy/sdk']).toBe('^2');
    expect(packageJson.peerDependencies?.['@farm.js/core']).toBe('>=0.1.0-beta.40 <0.2.0');
    expect(packageJson.peerDependencies?.['better-auth']).toBe('^1.6.5');
    expect(packageJson.peerDependencies?.convex).toBe('>=1.39.0');
    expect(packageJson.peerDependencies?.['@logtail/node']).toBe('^0.5');
    expect(packageJson.peerDependencies?.['@opentelemetry/api-logs']).toBe('^0.206');
    expect(packageJson.peerDependencies?.['@opentelemetry/exporter-logs-otlp-http']).toBe('^0.206');
    expect(packageJson.peerDependencies?.['@opentelemetry/resources']).toBe('^2');
    expect(packageJson.peerDependencies?.['@opentelemetry/sdk-logs']).toBe('^0.206');
    expect(packageJson.peerDependencies?.['@sentry/node']).toBe('^10');
    expect(packageJson.peerDependencies?.['posthog-node']).toBe('^5');
  });

  it('keeps only the core runtime dependencies installed by default', () => {
    const packageJson = readPackageJson();

    expect(packageJson.dependencies).toEqual({
      fflate: '0.8.3',
      jiti: '2.6.1',
      pino: '9.14.0',
      'pino-pretty': '11.3.0',
      zod: '4.6.7',
    });
  });
});
