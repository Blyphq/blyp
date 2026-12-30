# Blyp · Open-source logging for JavaScript and TypeScript

[Blyp](https://www.blyp.dev/) is an open-source logging library for JavaScript and TypeScript with structured logging, request tracing, framework integrations and a local log viewer. Use `@blyp/core` on Node.js or Bun and inspect local files in [Blyp Studio](https://www.blyp.dev/docs/cli) through the CLI. [Blyp Cloud](https://cloud.blyp.dev/) is a separate managed service.

[![Bun](https://img.shields.io/badge/Bun-1.2+-000000?style=flat&logo=bun)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-3178C6?style=flat&logo=typescript)](https://www.typescriptlang.org)
[![Elysia](https://img.shields.io/badge/Elysia-1.4+-00D8FF?style=flat)](https://elysiajs.com)

## Highlights

- Use it in standalone apps or with framework adapters.
- Create structured, request-scoped logs with `createStructuredLog`.
- Redact common secrets before logs reach output or downstream sinks.
- Ingest logs from browser and Expo apps into your backend flow.
- Forward logs to optional connectors such as New Relic, PostHog, Better Stack, Sentry, Databuddy, named HTTP endpoints, and OTLP targets.
- Run the same JavaScript example on Node.js or Bun. The HyperJS plugin requires Bun.
- Full TypeScript support across the main package and subpath exports.

## Installation

```bash
npm install @blyp/core@latest
```

`pnpm add @blyp/core@latest` | `yarn add @blyp/core@latest` | `bun add @blyp/core@latest`

If you use the Expo logger, also install `expo-network`.

```bash
npx expo install expo-network
```

## JavaScript quick start

Save this as `checkout.mjs`. Run `node checkout.mjs` or `bun checkout.mjs` from your application directory.

```js
import { logger } from '@blyp/core'

logger.info('Payment captured', { orderId: 'ord_42', amountCents: 2500 })
await logger.flush()
```

## TypeScript quick start

Keep related steps together in one [structured event](https://www.blyp.dev/docs/structured-logs). Save this as `checkout.ts` and run `bun checkout.ts` or use your project's TypeScript runner.

```ts
import { createStructuredLog, logger } from '@blyp/core'

const order: { id: string; items: number } = { id: 'ord_42', items: 2 }
const event = createStructuredLog('checkout', { orderId: order.id })
event.set({ items: order.items })
event.info('Payment captured')
event.emit({ status: 200, message: 'Checkout complete' })
await logger.flush()
```

In both examples, look for `ord_42` in `logs/log.ndjson` with the default server settings. Run `npx @blyp/cli studio` from the same directory to inspect the result.

## Add request logging

For [HyperJS on Bun](https://www.blyp.dev/docs/integrations/hyperjs), register `createLogger()` from `@blyp/core/hyperjs` once on the root app. Match `ctx.blypTraceId` to the `x-blyp-trace-id` response header. Try the [local trace explorer](https://github.com/Blyphq/blyp/tree/v0.1.42/examples/hyperjs) or [follow the HyperJS tutorial](https://www.blyp.dev/docs/guides/hyperjs-logging).

Explore the [logging guides](https://www.blyp.dev/docs/guides), [compare JavaScript and TypeScript loggers](https://www.blyp.dev/docs/guides/javascript-typescript-logging-libraries), or see [how Pino, Winston and Blyp handle a failed checkout](https://www.blyp.dev/docs/guides/pino-vs-winston-vs-blyp).

## Connect to Blyp Cloud

Create a project in [Blyp Cloud](https://cloud.blyp.dev) and copy its project key from Settings.
Create an [account API key](https://cloud.blyp.dev/account/api-keys) as a member of that project.
Set `BLYP_CLOUD_API_KEY` in your server environment and export it in the terminal running the CLI.
Keep this secret out of browser code, shell history, and source control.

From your Node.js or Bun application root, replace `blyp_proj_example` with the project key and run

```sh
npm install @blyp/core@latest
npx @blyp/cli cloud init blyp_proj_example
npx @blyp/cli cloud test
```

The CLI writes `blyp.config.json` and sends a test event when you run `cloud test`.
If you already have a config, merge the settings printed by `cloud init` into that file.
Look for **Hello from Blyp CLI** in your project logs.

In an async function on your server, try

```ts
import { logger } from '@blyp/core'

logger.info('Hello from Blyp')
const result = await logger.flush()
if (result && result.status !== 'delivered') console.error(result)
```

Long-running servers flush automatically. Await `logger.flush()` before a short-lived process exits or a serverless invocation ends.

## Structured logs

```ts
import { createStructuredLog } from '@blyp/core';

const log = createStructuredLog('checkout', {
  service: 'web-api',
  level: 'info',
  timestamp: new Date().toISOString(),
});

log.set({
  user: { id: 1, plan: 'pro' },
  cart: { items: 3, total: 9999 },
});

log.info('checkout started');
log.emit({ status: 200 });
```

Inside framework handlers, `createStructuredLog(...)` binds to the active request logger automatically. The final structured record is written when you call `.emit()`.

## Framework example

Blyp supports Elysia, Hono, [HyperJS](docs/README.md#hyperjs), Express, Fastify, NestJS, Next.js App Router, Farm.js, React Router, Astro, Nitro, Nuxt, TanStack Start, SolidStart, SvelteKit, Cloudflare Workers, and Convex.

```ts
import { Elysia } from 'elysia';
import { createLogger } from '@blyp/core/elysia';

const app = new Elysia()
  .use(createLogger({
    level: 'info',
    autoLogging: true,
    customProps: ({ blypTraceId }) => ({ requestId: blypTraceId }),
  }))
  .get('/', () => 'Hello World')
  .listen(3000);
```

The request ID appears on the console even with `file: { enabled: false }`. For [high-volume Elysia logging](docs/README.md#elysia), use `requestDetails: 'minimal'` to skip client details and caller lookup. An [existing Pino logger](docs/README.md#share-a-request-id-with-an-existing-pino-logger) can read the same ID with `getActiveRequestTraceId()`. File writes and rotation run asynchronously. See [file logging](docs/README.md#file-logging) for flushing and worker configuration.

See the [framework integration docs](docs/README.md#framework-integrations) for the full adapter matrix and framework-specific examples.

### Farm.js

```ts
// farm.config.ts
import { defineConfig } from '@farm.js/core';
import { blypPlugin } from '@blyp/core/farmjs';

export default defineConfig({
  plugins: [blypPlugin()],
});
```

```ts
// src/app/api/products/route.ts
import { logger } from '@blyp/core/farmjs';

export async function GET() {
  logger.info('loaded products');
  return Response.json({ ok: true });
}
```

The plugin automatically records requests, errors, selected Farm lifecycle events, browser navigation and performance telemetry, and browser errors. It currently supports Farm's Node and Bun server runtimes.

## Better Auth

Better Auth can be attached as a real Better Auth plugin and then reused by Blyp framework adapters for request enrichment.

```ts
import { betterAuth } from 'better-auth';
import { blyp } from '@blyp/core/better-auth';

export const auth = betterAuth({
  plugins: [
    blyp({
      clientLogging: true,
    }),
  ],
});
```

```ts
import { createLogger } from '@blyp/core/nextjs';
import { auth } from './auth';

export const nextLogger = createLogger({
  auth: {
    betterAuth: auth,
  },
});
```

```ts
import { createAuthClient } from 'better-auth/client';
import { blypClient } from '@blyp/core/better-auth';

export const authClient = createAuthClient({
  plugins: [blypClient()],
});

const logger = authClient.blyp.createLogger();
logger.info('mounted');
```

## Clerk

Clerk is integrated through Blyp's shared server auth config instead of a plugin. Blyp authenticates the incoming request with `@clerk/backend`, normalizes the auth state onto each server log record, and derives browser log identity on the server when your client logger posts to a Blyp endpoint such as `/blyp/log`.

```ts
import { clerk, createClerkClientLogger } from '@blyp/core/clerk';
import { createLogger } from '@blyp/core/nextjs';

export const nextLogger = createLogger({
  auth: {
    clerk: clerk({
      secretKey: process.env.CLERK_SECRET_KEY!,
      publishableKey: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY!,
      jwtKey: process.env.CLERK_JWT_KEY,
      authorizedParties: ['https://app.example.com'],
    }),
  },
  clientLogging: {
    path: '/blyp/log',
  },
});

export const clientLogger = createClerkClientLogger({
  endpoint: '/blyp/log',
});
```

See the [full Clerk integration docs](docs/README.md#clerk-auth) for Next.js, Express, React Router, and machine-authenticated examples.

## More features

- [Automatic redaction](docs/README.md#automatic-redaction) for common secrets, headers, and custom patterns.
- [Client and Expo logging](docs/README.md#client) for browser and mobile apps that send logs through your backend.
- [AI tracing](docs/README.md#ai-sdk-tracing) for Vercel AI SDK, Better Agent, [Eve agents](docs/README.md#eve-agent-tracing), [Cloudflare Agents events](docs/README.md#cloudflare-agents-events), OpenAI, Anthropic, and compatible transports.
- [Database logging](docs/README.md#database-logging) when file persistence is not the right fit.
- Connector forwarding for [New Relic](docs/README.md#new-relic-connector), [PostHog](docs/README.md#posthog-connector), [Databuddy](docs/README.md#databuddy-connector), [Better Stack](docs/README.md#better-stack-connector), [Sentry](docs/README.md#sentry-connector), [HTTP](docs/README.md#http-connector), and [OTLP](docs/README.md#otlp-connector).

## Documentation

- [Full documentation](docs/README.md)
- [Framework integrations](docs/README.md#framework-integrations)
- [Client and Expo logging](docs/README.md#client)
- [AI tracing](docs/README.md#ai-sdk-tracing)
- [Database logging](docs/README.md#database-logging)
- [PostHog connector](docs/README.md#posthog-connector)
- [Databuddy connector](docs/README.md#databuddy-connector)
- [Better Stack connector](docs/README.md#better-stack-connector)
- [Sentry connector](docs/README.md#sentry-connector)
- [HTTP connector](docs/README.md#http-connector)
- [New Relic logs, telemetry, browser/mobile monitoring, and account APIs](docs/connectors/newrelic.md)
- [OTLP connector](docs/README.md#otlp-connector)
- [Stability policy](STABILITY.md)
- [Security policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Test docs](tests/README.md)

## Development

```bash
bun install
bun run test
bun run build
bun run type-check
```

## License

[MIT](https://github.com/Blyphq/blyp/blob/main/LICENSE)

## Storageless ingestion

Use `destination: 'none'` to forward logs through enabled connectors or OTLP without local log files, database storage, or disk queues. At least one configured connector is required, and ingested client logs must select a ready target. See [configuration and client examples](docs/README.md#storageless-ingestion).

## Operational connector reliability

See the [PostHog/Sentry contracts](docs/connectors/contracts.md), [published-package investigation](docs/connectors/investigation.md), and [CarsXE migration example](docs/connectors/carsxe-migration.md) for structured errors, verified identity, final-payload privacy, bounded flushing and no-persistence operation. Run `npm run test:packed-connectors` to verify the packed package with real SDKs in isolated Node CommonJS/ESM applications.

## S3 storage

Set `destination: 's3'` to store compressed log batches in AWS S3, Cloudflare R2, or MinIO and browse them in Studio with explicit read allowances. Memory buffering is the default; persistent SQLite spooling is optional. See [S3 storage and Studio](docs/connectors/s3.md) for configuration, permissions, recovery, and provider validation status.
