# Blyp — Full documentation

Back to [README](../README.md)

This document contains detailed usage, all framework integrations, configuration reference, and advanced topics.

## Table of contents

- [Security](#security)
- [Basic logger usage](#basic-logger-usage)
- [Structured request batches](#structured-request-batches)
- [Automatic redaction](#automatic-redaction)
- [Errors](#errors)
- [Client](#client)
- [Clerk auth](#clerk-auth)
- [AI SDK tracing](#ai-sdk-tracing)
- [Framework integrations](#framework-integrations)
- [Database logging](#database-logging)
- [New Relic connector](#new-relic-connector)
- [Advanced configuration](#advanced-configuration)
- [Frontend + Backend log sync](#frontend--backend-log-sync)
- [Runtime detection](#runtime-detection)
- [Color utilities](#color-utilities)
- [Configuration reference](#configuration-reference)
- [Log levels](#log-levels)
- [HTTP request logging](#http-request-logging)
- [File logging](#file-logging)
- [Performance](#performance)

---

## Security

For responsible disclosure, scope, and maintainer response commitments, see [SECURITY.md](../SECURITY.md). Suspected vulnerabilities should be reported through GitHub's private advisory flow rather than public issues.

## Basic logger usage

```typescript
import { logger } from '@blyp/core';

// Basic logging
logger.info('Hello world');
logger.success('Operation completed');
logger.critical('Critical error occurred');
logger.debug('Debug information');
logger.error('Something went wrong');
logger.warning('Warning message');

// Table logging with visual output
logger.table('User data', { 
  name: 'John Doe', 
  age: 30, 
  city: 'New York' 
});

// Logging with metadata
logger.info('User login', { 
  userId: 123, 
  timestamp: new Date().toISOString() 
});
```

## Structured request batches

```typescript
import { createStructuredLog } from '@blyp/core';

const structuredLog = createStructuredLog('checkout', {
  service: 'web-api',
  level: 'info',
  timestamp: new Date().toISOString(),
});

structuredLog.set({
  user: { id: 1, plan: 'pro' },
  cart: { items: 3, total: 9999 },
});

structuredLog.info('user logged in');
structuredLog.info('item added to cart');
structuredLog.emit({ status: 200 });
```

Typed usage:

```typescript
import { createStructuredLog } from '@blyp/core';

const structuredLog = createStructuredLog<{
  message: string;
  level: string;
  timestamp: string;
  hostname?: string;
  port?: number;
}>('test', {
  message: 'Hello Elysia',
  level: 'info',
  timestamp: new Date().toISOString(),
  hostname: '127.0.0.1',
  port: 3000,
});
```

Inside framework handlers, the imported `createStructuredLog(...)` binds to the active request-scoped logger automatically, so request metadata and framework `customProps` are merged into the final payload at emit time.

Structured logs are written only when you call `.emit()`. In framework request handlers, a structured emit suppresses the default auto `http_request` / `http_error` record for that request. If you also call the root `logger` in the same request after starting a request-scoped structured log, Blyp warns once and ignores the root logger write.

---

## Automatic redaction

Blyp redacts sensitive values at the source. Redaction runs before console output, file writes, database inserts, connector forwarding, client-log ingestion forwarding, and framework request logging.

Default redacted keys:

`password`, `passwd`, `pwd`, `secret`, `token`, `api_key`, `apikey`, `api_secret`, `authorization`, `auth`, `x-api-key`, `private_key`, `privatekey`, `access_token`, `refresh_token`, `client_secret`, `session`, `cookie`, `set-cookie`, `ssn`, `credit_card`, `card_number`, `cvv`, `cvc`, `otp`, `pin`

Built-in pattern scanning also redacts:

- Bearer tokens as `[REDACTED:bearer]`
- JWTs as `[REDACTED:jwt]`
- common API key formats as `[REDACTED:api_key]`
- 16-digit Luhn-valid card numbers as `[REDACTED:card]`

Configure extra redaction in `blyp.config.*`:

```typescript
import { defineConfig } from '@blyp/core';

export default defineConfig({
  redact: {
    keys: ['my_custom_secret', 'internal_token'],
    paths: ['user.ssn', 'payment.**.raw'],
    patterns: [/MY_ORG_[A-Z0-9]{32}/],
    disablePatternScanning: false,
  },
});
```

Example:

```typescript
logger.info('Authorization Bearer sk-12345678901234567890', {
  user: { password: 'hunter2' },
  payment: { raw: '4111 1111 1111 1111' },
});
```

This writes redacted output only. Blyp never stores the original secret in its log sinks.

Notes:

- `redact.paths` supports exact dot paths, numeric array indexes, `*`, and `**`
- `patterns` are runtime regexes, so prefer executable config such as `blyp.config.ts`
- set `disablePatternScanning: true` only if you explicitly want key/path-only redaction
- request headers `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, and `X-Auth-Token` are redacted by default

---

## Errors

### Application Errors

```typescript
import { createError, HTTP_CODES } from '@blyp/core';

throw createError({
  status: 404,
  message: 'User not found',
});

const PAYMENT_AMOUNT_INVALID = HTTP_CODES.BAD_REQUEST.extend({
  code: 'INVALID_PAYMENT_AMOUNT',
  message: 'Invalid payment amount',
  why: 'The amount must be a positive number',
  fix: 'Pass a positive integer in cents',
});

throw PAYMENT_AMOUNT_INVALID.create({
  link: 'https://docs.example.com/payments/declined',
});
```

`createError` returns a throwable `BlypError` and logs it immediately by default. Pass a request-scoped `logger` to route the log through framework context, or set `skipLogging: true` when you only want the throwable instance.

---

## Client

### Client Error Parsing

```typescript
import { parseError } from '@blyp/core/client';

const response = await fetch('/api/payments', {
  method: 'POST',
});

if (!response.ok) {
  throw await parseError(response);
}
```

`parseError` is browser-safe and returns a `BlypError`. It does not log by default, but you can pass a logger if you want a parsed client-side error to be emitted.

```typescript
const error = parseError({
  error: {
    status: 404,
    message: 'User not found',
    fix: 'Check the user id',
  },
});
```

### Client Logger Sync

```typescript
import { createClientLogger } from '@blyp/core/client';

const logger = createClientLogger({
  endpoint: '/inngest',
  metadata: () => ({
    app: 'dashboard',
  }),
  delivery: {
    maxRetries: 3,
    retryDelayMs: 5000,
  },
});

logger.info('hydrated', { route: window.location.pathname });
logger.error(new Error('Button failed to render'));
logger.child({ feature: 'checkout' }).warn('Client validation failed');
```

The client logger logs to the browser console by default and queues remote events in memory when delivery fails. By default it retries offline, network, `429`, and `5xx` failures up to `3` times with a `5000ms` delay and keeps up to `100` pending events before dropping the oldest queued item. It uses `POST /inngest` by default, but you can override the path and delivery policy.

Set `pageContext: 'path-only'` to send only `window.location.pathname` as page context. The default, `'full'`, also includes the current URL, query string, hash, title, and referrer.

### Expo Logger Sync

```typescript
import { createExpoLogger } from '@blyp/core/expo';

const logger = createExpoLogger({
  endpoint: 'https://api.example.com/inngest',
  metadata: () => ({
    app: 'mobile',
  }),
  delivery: {
    maxRetries: 3,
    retryDelayMs: 5000,
  },
});

logger.info('mounted', { screen: 'home' });
logger.error(new Error('Failed to load profile'));
```

Install `expo-network` in your Expo app before using the logger:

```bash
npx expo install expo-network
```

The Expo logger uses the runtime `fetch` implementation to send logs and reads connectivity metadata from `expo-network`. The `endpoint` must be an absolute `http://` or `https://` URL because Expo apps do not have a browser origin. Failed deliveries are queued in memory and retried by default `3` times with `5000ms` delay, with a default queue limit of `100`.

---

## Clerk auth

Blyp integrates Clerk through `@blyp/core/clerk`. Unlike Better Auth, Clerk does not expose a server plugin surface that Blyp can attach to, so Blyp resolves auth per request with `@clerk/backend` and stores the normalized Clerk auth context on every server record emitted during that request.

### Next.js

```typescript
import { clerk } from '@blyp/core/clerk';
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
```

### Express

```typescript
import express from 'express';
import { clerk } from '@blyp/core/clerk';
import { createLogger } from '@blyp/core/express';

const app = express();

app.use(createLogger({
  auth: {
    clerk: clerk({
      secretKey: process.env.CLERK_SECRET_KEY!,
      publishableKey: process.env.CLERK_PUBLISHABLE_KEY!,
      jwtKey: process.env.CLERK_JWT_KEY,
      authorizedParties: ['https://app.example.com'],
    }),
  },
  clientLogging: {
    path: '/blyp/log',
  },
}));
```

### React Router

```typescript
import { clerk } from '@blyp/core/clerk';
import { createLogger } from '@blyp/core/react-router';

export const routerLogger = createLogger({
  auth: {
    clerk: clerk({
      secretKey: process.env.CLERK_SECRET_KEY!,
      publishableKey: process.env.CLERK_PUBLISHABLE_KEY!,
      jwtKey: process.env.CLERK_JWT_KEY,
      authorizedParties: ['https://app.example.com'],
    }),
  },
  clientLogging: {
    path: '/blyp/log',
  },
});
```

### Client logger

```typescript
import { createClerkClientLogger } from '@blyp/core/clerk';

const logger = createClerkClientLogger({
  endpoint: '/blyp/log',
});

logger.info('clicked upgrade');
```

The Clerk client helper is intentionally thin. It wraps Blyp's browser logger, defaults to `POST /blyp/log`, and does not trust or send Clerk identity fields by default. The server derives the final identity from the Clerk-authenticated request.

### Machine-authenticated requests

Use Clerk's `authenticateRequest()` options when you need to accept machine tokens:

```typescript
import { clerk } from '@blyp/core/clerk';

const auth = clerk({
  secretKey: process.env.CLERK_SECRET_KEY!,
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY!,
  authenticateRequestOptions: ({ source }) => ({
    acceptsToken: source === 'client_ingestion' ? 'any' : ['session_token', 'oauth_token'],
  }),
});
```

Machine-authenticated requests are normalized with `actor.kind = 'machine'`, the machine actor id, Clerk token type, and any available `scopes` or `clientId`.

### `hydrateUser`

`hydrateUser` is disabled by default because it introduces a Backend API read when a user id is present. Turn it on only if you need email or display name enrichment from Clerk's BAPI:

```typescript
import { clerk } from '@blyp/core/clerk';

const auth = clerk({
  secretKey: process.env.CLERK_SECRET_KEY!,
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY!,
  hydrateUser: {
    cacheTtlMs: 30000,
  },
});
```

If user hydration fails, Blyp still logs the request and leaves the hydrated fields undefined.

### Limitations

- Clerk does not support a Better Auth-style server plugin attached to an `auth.ts` instance, so Blyp integrates through request authentication instead.
- Clerk-hosted auth UI and API traffic is only logged when it passes through your application as normal app traffic.

---

## AI SDK tracing

Blyp supports these AI tracing integrations:

- `@blyp/core/ai/vercel` for Vercel AI SDK middleware
- `@blyp/core/ai/better-agent` for Better Agent plugins and manual trackers
- `@blyp/core/ai/eve` for durable Eve agent turn tracing
- `@blyp/core/ai/cloudflare` for Cloudflare Agents native event logging in Workers
- `@blyp/core/ai/openai` and `@blyp/core/ai/anthropic` for direct provider SDK wrappers

Blyp normalizes telemetry. It does not expose a cross-provider generation API.

Install the AI SDK in apps that use this entrypoint:

```bash
bun add ai
```

Install Better Agent in apps that use the Better Agent entrypoint:

```bash
bun add @better-agent/core
```

### Quick start

```typescript
import { generateText } from 'ai';
import { anthropic } from '@ai-sdk/anthropic';
import { blypModel } from '@blyp/core/ai/vercel';

const model = blypModel(anthropic('claude-sonnet-4-5'), {
  operation: 'support_chat',
  metadata: {
    team: 'support',
  },
});

const result = await generateText({
  model,
  prompt: 'Write a refund reply for this customer',
});
```

### Advanced middleware usage

```typescript
import { wrapLanguageModel } from 'ai';
import { anthropic } from '@ai-sdk/anthropic';
import { blypMiddleware } from '@blyp/core/ai/vercel';

const model = wrapLanguageModel({
  model: anthropic('claude-sonnet-4-5'),
  middleware: blypMiddleware({
    operation: 'support_chat',
  }),
});
```

### Hooks and context

```typescript
const model = blypModel(anthropic('claude-sonnet-4-5'), {
  hooks: {
    onStart(context) {
      context.setMetadata({ route: 'refunds' });
    },
    onFinish(context) {
      console.log(context.usage?.totalTokens);
    },
    onError(context) {
      console.error(context.error);
    },
  },
});
```

`BlypMiddlewareContext` includes the trace id, operation, provider, model, call type, logger, raw params, metadata, usage, finish reason, streamed/output text, tool call records, and helper methods for `setMetadata(...)` and `disableCapture(...)`.

### Defaults and privacy

- `operation` defaults to `ai.generate` for non-streaming calls and `ai.stream` for streaming calls.
- The active request-scoped Blyp logger is used automatically when framework request context is active.
- Outside request context, Blyp falls back to the root logger unless you pass `logger`.
- Input, output, reasoning, tool payloads, and stream chunks are not captured unless you enable them.
- `exclude.metadataPaths`, `exclude.toolNames`, and `exclude.providerOptions` run before Blyp writes the final structured record.
- Content and event limits are capped. When Blyp truncates captured data, it keeps summary metrics and marks the trace as truncated.

### Cloudflare Agents events

Use `@blyp/core/ai/cloudflare` with Agents `~0.30.0` to log native lifecycle, RPC, tool, scheduling, workflow, MCP, chat recovery, and error events. The adapter implements Cloudflare's [Observability interface](https://developers.cloudflare.com/agents/runtime/operations/observability/diagnostics-channels/).

```bash
bun add @blyp/core@latest agents@~0.30.0
bun add zod@^4 @modelcontextprotocol/client@2.3.1 @modelcontextprotocol/server@2.3.1 @modelcontextprotocol/sdk@1.32.1
```

The second command supplies the pinned SDK's required Zod and MCP peers if your application does not already have them. Install additional SDK peers for the features your application uses. Keep your normal Durable Object bindings, migrations, and `nodejs_compat` Wrangler configuration; the adapter requires no extra binding or storage.

```ts
import { Agent } from 'agents';
import { blypObservability } from '@blyp/core/ai/cloudflare';

export class SupportAgent extends Agent {
  override observability = blypObservability({
    metadata: { service: 'support' },
  });
}
```

The default writer emits structured records to Workers console with `console.info`, `console.warn`, or `console.error`. It does not load the Node logger, read project config, or use file/SQLite storage. Redaction is configured per adapter with `redact`; `initWorkersLogger()` does not configure the adapter's default writer.

Each selected event produces an `ai_agent_event` record with a unique group ID. Its `ai` object contains `sdk: 'cloudflare-agents-sdk'`, `provider: 'cloudflare'`, `operation: 'cloudflare.agent.event'`, the native `eventType`, source `timestamp`, and optional `agentName`/`instanceName`. Safe attributes retain known scalar technical IDs, method/tool/callback names, counters, timings, flags, and statuses. Error events have `hasError: true`; error text, email payload addresses/subjects, authorization URLs, unknown fields, and detailed payloads are omitted by default.

Names ending in `error`, `failed`, or `exhausted`, populated payload errors, and error/failed statuses use error severity. Names ending in `retry`, `warning`, `stalled`, `interrupted`, `deadline`, `degraded`, or `conflict` use warning severity. Other events, including cancellations and approval rejections, use informational severity.

```ts
const observability = blypObservability({
  operation: 'support.events',
  events: ['rpc', 'rpc:error', 'tool:result', 'schedule:error'],
  metadata: { team: 'support' },
  capture: { payload: true }, // Opt in only when application content is safe to store.
  exclude: {
    payloadPaths: ['private', 'result.internal'],
    metadataPaths: ['internal'],
    toolNames: ['private_lookup'],
  },
  redact: { keys: ['customerEmail'], paths: ['ai.metadata.tenant'] },
  limits: { maxContentBytes: 16_384 },
});
```

`events` defaults to all native events; `false` or `[]` disables Blyp records. Payload paths are relative to the native payload and also exclude matching safe attributes. Metadata paths are relative to `metadata`; `redact.paths` address the complete record, such as `ai.payload.result.email`.

Credentials and MCP authorization URLs are removed even with payload capture enabled. URL usernames, passwords, query strings, and fragments are stripped, including protocol-relative URLs and opaque URL schemes. Capture reads own data fields and ignores accessors, so logging does not run application getters. Exclusion and redaction run before data reaches a custom logger. Each optional attributes, payload, or metadata value is omitted if its serialized UTF-8 size exceeds the budget, and `ai.truncated` is set. Finite limits are floored and clamped to zero; invalid limits use 16,384 bytes. Zero omits optional data.

Pass `logger` to use an existing Workers request logger, compatible Blyp logger, or another object implementing `BlypCloudflareAgentsLogger`. Only its `createStructuredLog` method is required:

```ts
import { createWorkersLogger } from '@blyp/core/workers';

// Inside a request handler with an existing Request:
const log = createWorkersLogger(request);
const requestObserver = blypObservability({ logger: log });
```

By default, the adapter also forwards the original event to Cloudflare's `genericObservability`, preserving diagnostics-channel and Tail Worker behavior. Blyp event filters, capture controls, redaction, and limits affect Blyp records only; native diagnostics still receive the original event. Set `forward: false` to disable forwarding, or supply another `Observability` implementation to replace the forwarding destination. No global subscription is installed. Emission is synchronous and best effort; forwarding and logging failures are isolated and produce at most one generic warning per adapter instance.

This integration logs individual native events. It does not aggregate turns or capture model transcripts, token usage, or direct `env.AI.run()` calls. The model tracing adapters documented elsewhere on this page remain separate Node-based integrations; they are not presented as Workers-compatible.

### Eve agent tracing

Use Node.js 24 or newer and Eve `~0.80.1`. Install Eve's required AI SDK 7 peer in your Eve application:

```bash
bun add @blyp/core@latest eve@~0.80.1 ai@^7.0.137
```

The Eve hook uses `eve/hooks` and `eve/context`; it does not wrap the AI SDK model. Blyp's separate `ai/vercel` adapter currently targets AI SDK 6. If you also use that adapter, keep its SDK 6 integration separate from your Eve application's SDK 7 dependency. The package accepts either major as an optional peer because these entrypoints target different SDK versions.

Keep Blyp external in Eve's authored-module build so dependency-relative imports used by its configuration loader keep their package paths. Merge this setting into your existing agent configuration:

```ts
// agent/agent.ts
import { defineAgent } from 'eve';

export default defineAgent({
  build: { externalDependencies: ['@blyp/core'] },
  // Preserve your existing model and other settings here.
});
```

Create a hook file so Eve discovers it automatically:

```ts
// agent/hooks/blyp.ts
import { blypHook } from '@blyp/core/ai/eve';

export default blypHook({
  // Optional: logger: yourBlypLogger,
  capture: {
    input: false,
    output: false,
  },
});
```

The hook emits one `ai_trace` for each completed, failed, or cancelled turn through the configured logger's destinations. `turn.waiting` and interim assistant messages keep the turn open. Session termination finalizes an outstanding turn with `incompleteEnd: true`. Cancelled turns have `outcome: 'cancelled'`, `finishReason: 'abort'`, and informational severity; failed turns use error severity.

Each trace includes `sdk: 'eve-sdk'`, `provider: 'eve'`, `operation: 'eve.turn'`, `method: 'agent.turn'`, session/turn IDs, agent name, channel kind, step/failure counts, waiting information, and parent/child session links when available. The hook uses the reported step model ID unless you supply a model override; before any model step, the model is `unknown`.

```ts
export default blypHook({
  operation: 'support.turn',
  resolveTurn: async ({ agentName, parentSessionId }) => ({
    provider: 'openai',
    model: 'your-model-id',
    metadata: { workflow: agentName, delegated: Boolean(parentSessionId) },
  }),
  capture: {
    input: true,
    output: true,
    toolInputs: true,
    toolOutputs: true,
    // reasoning and streamEvents remain disabled
  },
  exclude: {
    requestPaths: ['parts.0.url'],
    responsePaths: ['private'],
    metadataPaths: ['internal'],
    toolNames: ['private_lookup'],
  },
  limits: { maxContentBytes: 16_384, maxEvents: 200, maxToolCalls: 50 },
});
```

Resolver values override static provider, model, and operation options. Connector-owned identity and outcome fields take precedence over user metadata. Resolver and callback failures do not stop the agent. The hook supports the shared `onStart`, `onEvent`, `onFinish`, and `onError` callbacks and capture restrictions; `onEvent` receives normalized Blyp AI events.

Usage sums reported `step.completed` model calls only. Session totals already include delegated usage and are not added. Cache reads map to `cachedInputTokens`; reported cost and cache writes appear as `metadata.costUsd` and `metadata.cacheWriteTokens`. Missing usage remains absent. Tool partial outputs replace earlier previews; asynchronous task receipts do not finalize a tool, which settles on `task.settled`. Structured results take precedence over assistant text. Runtime error messages/details are omitted; failed traces retain the runtime error code and a generic failure message.

**Durability and privacy:** capture is disabled by default, including input, output, reasoning, tools, and streams. Enabled captured content is redacted, excluded, and bounded before it enters Eve's durable per-session state and is sanitized again for logging. The accumulator shares one content budget; custom metadata has a separate budget of the same size. Recent block/tool details replace older details at their limits, while aggregate usage continues; `metadata.truncated` marks dropped data. Incomplete streamed tool-input JSON is not persisted; validated tool inputs are captured from `actions.requested`. Raw provider payloads are unavailable. Captured content lives in Eve's durable state until the turn ends and remains subject to Eve's storage/retention policies.

The default durable state key is `blyp.ai.eve.v1`. Install one hook per agent, or assign distinct `stateKey` values for independent hooks. Install the hook separately in each child agent to trace child turns; root hooks only record delegation links. Tracing attached mid-turn sets `incompleteStart: true`. Timing uses event timestamps and includes time spent waiting.

Delivery is best effort through existing Blyp sinks. Emission and Eve's state checkpoint are not atomic: a crash between them can duplicate a trace, using the same persisted trace ID where available. A retried Eve model step can emit new events with the same turn/step coordinates and no attempt identifier; usage describes observed reported calls, not exclusively the attempt that eventually succeeded. No historical stream ingestion or exactly-once guarantee is provided.

See [Eve hooks](https://eve.dev/docs/guides/hooks), [durable state](https://eve.dev/docs/concepts/state), and [session lifecycle](https://eve.dev/docs/concepts/sessions-runs-and-streaming).

### Better Agent tracing

Use the Better Agent plugin to emit one aggregated `ai_trace` for each Better Agent run.

```typescript
import { betterAgent } from '@better-agent/core';
import { blypPlugin } from '@blyp/core/ai/better-agent';

const app = betterAgent({
  agents: [supportAgent],
  plugins: [
    blypPlugin({
      operation: 'support_chat',
      metadata: { team: 'support' },
      capture: {
        input: true,
        output: true,
        toolInputs: true,
        toolOutputs: true,
      },
    }),
  ],
});
```

The Better Agent integration observes committed runtime events through `onEvent` and aggregates per-step model usage through `onAfterModelCall`. Each run emits one final structured `ai_trace` record keyed by the Better Agent `runId`.

#### Resolver example

Use `resolveRun(...)` when you want Better Agent traces to report the provider and model behind an agent rather than the default `provider: 'better-agent'` and `model: agentName`.

```typescript
import { blypPlugin } from '@blyp/core/ai/better-agent';

const plugin = blypPlugin({
  resolveRun({ agentName }) {
    if (agentName === 'support-agent') {
      return {
        provider: 'openai',
        model: 'gpt-5',
        operation: 'support_chat',
        metadata: { route: 'support' },
      };
    }
  },
});
```

#### Manual tracker

Use `createBetterAgentTracker(...)` when you need to wire events yourself instead of registering the app-level plugin.

```typescript
import { createBetterAgentTracker } from '@blyp/core/ai/better-agent';

const tracker = createBetterAgentTracker({
  capture: {
    output: true,
    rawProviderPayload: true,
  },
});

await tracker.onEvent(runStartedEvent);
await tracker.onAfterModelCall(modelResponse, { stepIndex: 0 });
await tracker.onEvent(runFinishedEvent);
```

Limitations:

- The manual tracker needs `onAfterModelCall(...)` for full multi-step usage aggregation and per-step raw provider payload capture.
- Without a resolver, Better Agent traces default to `provider: 'better-agent'` and `model: agentName`.
- Better Agent traces use the same privacy controls as the other Blyp AI integrations, so captured input, output, reasoning, tools, raw payloads, and stream events stay off until you enable them.

### Captured data

Each invocation emits one structured `ai_trace` record through Blyp's normal structured logging pipeline. Successful traces log at `info`. Failed traces log at `error` and include recoverable `ai.errorType` and `ai.errorCode` fields when available.

The normalized payload includes:

- AI SDK provider and model id
- operation name
- `generate` vs `stream` call type
- input/output/total token usage
- finish reason
- time to first chunk for streams
- total duration
- tokens per second when output token count is available
- best-effort tool call events and tool results

### Limitations

- Vercel middleware and provider wrappers are separate surfaces. Blyp does not translate request params across providers.
- OpenRouter support in v1 goes through `wrapOpenAI(..., { provider: 'openrouter' })`.
- Tool call tracing is best-effort and only captures what AI SDK middleware surfaces.
- Blyp does not install a separate AI sink; AI traces flow through the normal Blyp logger, connectors, and file or database destinations.

## Provider SDK tracing

### OpenAI

```typescript
import OpenAI from 'openai';
import { wrapOpenAI } from '@blyp/core/ai/openai';

const client = wrapOpenAI(
  new OpenAI({ apiKey: process.env.OPENAI_API_KEY }),
  {
    operation: 'draft_blog_intro',
  }
);

const result = await client.responses.create({
  model: 'gpt-5',
  input: 'Write a short intro about edge logging',
});
```

### Anthropic

```typescript
import Anthropic from '@anthropic-ai/sdk';
import { wrapAnthropic } from '@blyp/core/ai/anthropic';

const client = wrapAnthropic(
  new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }),
  {
    operation: 'summarize_ticket',
  }
);

const result = await client.messages.create({
  model: 'claude-sonnet-4-5',
  max_tokens: 500,
  messages: [{ role: 'user', content: 'Summarize this support thread' }],
});
```

### OpenRouter

```typescript
import OpenAI from 'openai';
import { wrapOpenAI } from '@blyp/core/ai/openai';

const client = wrapOpenAI(
  new OpenAI({
    apiKey: process.env.OPENROUTER_API_KEY,
    baseURL: 'https://openrouter.ai/api/v1',
  }),
  {
    provider: 'openrouter',
    operation: 'route_experiment',
  }
);
```

### Optional fetch tracing

```typescript
import OpenAI from 'openai';
import { blypFetch } from '@blyp/core/ai/fetch';

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  fetch: blypFetch(fetch, {
    metadata: { service: 'assistant-api' },
  }),
});
```

### Wrapper vs fetch

- Provider wrappers are the authoritative source for usage, finish reason, tool calls, content capture, and final `ai_trace`.
- `blypFetch` is optional and secondary. Use it for transport latency, status codes, request ids, and low-level debugging.
- Content capture is metadata-only by default for both surfaces. Input, output, tool payloads, reasoning, stream events, and raw provider payload capture stay off until explicitly enabled.

---

## Database logging

Use database logging when your deployment cannot safely write local files, especially in serverless environments. Blyp treats this as the primary persistence destination, not as a connector, so Better Stack, PostHog, Sentry, and OTLP continue to work independently.

Database mode supports:

- Postgres
- MySQL
- Prisma adapters
- Drizzle adapters

Database mode requires an executable config file such as `blyp.config.ts` or runtime config passed directly to `createStandaloneLogger()` or a framework logger factory. `blyp.config.json` is intentionally not enough because Prisma and Drizzle adapters are runtime objects.

### Prisma

```typescript
import { PrismaClient } from '@prisma/client';
import { createPrismaDatabaseAdapter } from '@blyp/core/database';

const prisma = new PrismaClient();

export default {
  destination: 'database',
  database: {
    dialect: 'postgres',
    adapter: createPrismaDatabaseAdapter({
      client: prisma,
      model: 'blypLog',
    }),
  },
};
```

### Drizzle

```typescript
import { createDrizzleDatabaseAdapter } from '@blyp/core/database';
import { db } from './db';
import { blypLogs } from './db/schema/blyp';

export default {
  destination: 'database',
  database: {
    dialect: 'mysql',
    adapter: createDrizzleDatabaseAdapter({
      db,
      table: blypLogs,
    }),
  },
};
```

### Flushing

All Blyp loggers now expose:

```typescript
await logger.flush();
await logger.shutdown();
```

Promise-based and hook-driven framework integrations such as Hono, HyperJS, Elysia, Next.js, React Router, Astro, Nitro, Nuxt, SolidStart, SvelteKit, and TanStack Start flush automatically in database mode so request logs are persisted before the response completes. For callback-style servers like Express, Fastify, and NestJS, call `await logger.flush()` at your own boundary when you need the same guarantee.

### CLI schema setup

Use the Blyp CLI to scaffold and apply the `blyp_logs` schema:

```bash
blyp logs init --adapter prisma --dialect postgres
blyp logs init --adapter prisma --dialect mysql
blyp logs init --adapter drizzle --dialect postgres
blyp logs init --adapter drizzle --dialect mysql
```

The generated schema stores the full canonical record plus extracted query fields like `level`, `type`, `group_id`, `status`, and `duration`.

---

## PostHog connector

Use `blyp.config.ts` by default for typed authoring and autocomplete. `blyp.config.js` and `blyp.config.json` are also supported when you need them:

```typescript
import { defineConfig } from '@blyp/core';

export default defineConfig({
  connectors: {
    posthog: {
      enabled: true,
      mode: 'auto',
      projectKey: process.env.POSTHOG_PROJECT_KEY,
      host: 'https://us.i.posthog.com',
      errorTracking: {
        enabled: true,
        mode: 'auto',
        enableExceptionAutocapture: true,
      },
    },
  },
});
```

Static JSON config works too:

```json
{
  "connectors": {
    "posthog": {
      "enabled": true,
      "mode": "manual",
      "projectKey": "phc_xxx"
    }
  }
}
```

`mode: "auto"` forwards normal server-side Blyp logs to PostHog automatically. `mode: "manual"` keeps the regular Blyp logger local-only and lets you opt in with the PostHog subpath:

```typescript
import {
  capturePosthogException,
  createPosthogErrorTracker,
  createPosthogLogger,
  createStructuredPosthogLogger,
} from '@blyp/core/posthog';

const posthogLogger = createPosthogLogger();
posthogLogger.info('manual posthog log');
createPosthogErrorTracker().capture(new Error('manual posthog exception'));
capturePosthogException(new Error('wrapped posthog exception'));

const structured = createStructuredPosthogLogger('checkout', {
  orderId: 'ord_123',
});
structured.info('manual start');
structured.emit({ status: 200 });
```

`connectors.posthog.errorTracking` controls PostHog exception capture:

```typescript
export default {
  connectors: {
    posthog: {
      enabled: true,
      projectKey: process.env.POSTHOG_PROJECT_KEY,
      errorTracking: {
        enabled: true,
        mode: 'auto',
        enableExceptionAutocapture: true,
      },
    },
  },
};
```

With `errorTracking.mode: "auto"`, Blyp captures handled server errors, promotes client `error` and `critical` connector logs into PostHog exceptions, and can enable uncaught exception / unhandled rejection autocapture. With `errorTracking.mode: "manual"`, only the explicit `@blyp/core/posthog` exception APIs run automatically.

Browser and Expo loggers can request PostHog forwarding through the existing Blyp ingestion route:

```typescript
import { createClientLogger } from '@blyp/core/client';

const logger = createClientLogger({
  endpoint: '/inngest',
  connector: 'posthog',
});
```

```typescript
import { createExpoLogger } from '@blyp/core/expo';

const logger = createExpoLogger({
  endpoint: 'https://api.example.com/inngest',
  connector: 'posthog',
});
```

The browser and Expo connectors do not send directly to PostHog. They continue to send to Blyp's ingestion endpoint and Blyp forwards to PostHog when the server connector is configured. Browser and Expo apps do not use `posthog-node` directly. Workers are still out of scope for this connector.

---

## Databuddy connector

Use Databuddy when you want Blyp logs and handled errors forwarded as Databuddy events:

```typescript
export default {
  connectors: {
    databuddy: {
      enabled: true,
      mode: 'auto',
      apiKey: process.env.DATABUDDY_API_KEY,
      websiteId: process.env.DATABUDDY_WEBSITE_ID,
      enableBatching: true,
    },
  },
};
```

Static JSON config works too:

```json
{
  "connectors": {
    "databuddy": {
      "enabled": true,
      "mode": "manual",
      "apiKey": "db_xxx",
      "websiteId": "site_xxx"
    }
  }
}
```

Databuddy requires both `apiKey` and `websiteId`. Blyp marks the connector as missing until both values are present.

`mode: "auto"` forwards normal server-side Blyp logs to Databuddy automatically and captures handled server errors as Databuddy `error` events. `mode: "manual"` keeps the regular Blyp logger local-only and lets you opt in with the Databuddy subpath:

```typescript
import {
  captureDatabuddyException,
  createDatabuddyErrorTracker,
  createDatabuddyLogger,
  createStructuredDatabuddyLogger,
} from '@blyp/core/databuddy';

const databuddyLogger = createDatabuddyLogger();
databuddyLogger.info('manual databuddy log');
createDatabuddyErrorTracker().capture(new Error('manual databuddy exception'));
captureDatabuddyException(new Error('wrapped databuddy exception'));

const structured = createStructuredDatabuddyLogger('checkout', {
  orderId: 'ord_123',
});
structured.info('manual start');
structured.emit({ status: 200 });
```

Browser and Expo loggers can request Databuddy forwarding through the existing Blyp ingestion route:

```typescript
import { createClientLogger } from '@blyp/core/client';

const logger = createClientLogger({
  endpoint: '/inngest',
  connector: 'databuddy',
});
```

```typescript
import { createExpoLogger } from '@blyp/core/expo';

const logger = createExpoLogger({
  endpoint: 'https://api.example.com/inngest',
  connector: 'databuddy',
});
```

The browser and Expo connectors do not send directly to Databuddy. They continue to send to Blyp's ingestion endpoint and Blyp forwards to Databuddy when the server connector is configured. Browser and Expo apps do not use `@databuddy/sdk` directly. Workers are still out of scope for this connector.

---

## Better Stack connector

Use Better Stack when you want Blyp logs forwarded into Better Stack Logs through `@logtail/node`.

Configure `connectors.betterstack`:

```typescript
export default {
  connectors: {
    betterstack: {
      enabled: true,
      mode: 'auto',
      sourceToken: process.env.SOURCE_TOKEN,
      ingestingHost: process.env.INGESTING_HOST,
      errorTracking: {
        dsn: process.env.BETTERSTACK_ERROR_TRACKING_DSN,
        tracesSampleRate: 1.0,
      },
    },
  },
};
```

`INGESTING_HOST` must be a full absolute `http://` or `https://` URL. Blyp does not auto-read `SOURCE_TOKEN` or `INGESTING_HOST`; wire them through your config explicitly.

`mode: "auto"` forwards normal server-side Blyp logs to Better Stack automatically. `mode: "manual"` keeps the regular Blyp logger local-only and lets you opt in with the Better Stack subpath:

```typescript
import {
  captureBetterStackException,
  createBetterStackErrorTracker,
  createBetterStackLogger,
  createStructuredBetterStackLogger,
} from '@blyp/core/betterstack';

const betterStackLogger = createBetterStackLogger();
betterStackLogger.info('manual better stack log');
createBetterStackErrorTracker().capture(new Error('manual better stack exception'));
captureBetterStackException(new Error('wrapped better stack exception'));

const structured = createStructuredBetterStackLogger('checkout', {
  orderId: 'ord_123',
});
structured.info('manual start');
structured.emit({ status: 200 });
```

Configure `connectors.betterstack.errorTracking.dsn` when you want Better Stack error tracking through the Sentry SDK:

```typescript
export default {
  connectors: {
    betterstack: {
      enabled: true,
      sourceToken: process.env.SOURCE_TOKEN,
      ingestingHost: process.env.INGESTING_HOST,
      errorTracking: {
        dsn: process.env.BETTERSTACK_ERROR_TRACKING_DSN,
        tracesSampleRate: 1.0,
      },
    },
  },
};
```

With Better Stack error tracking configured, Blyp captures handled server errors, promotes client `error` and `critical` connector logs into exceptions, and exposes manual exception helpers through `@blyp/core/betterstack`.

Browser and Expo loggers can request Better Stack forwarding through the existing Blyp ingestion route:

```typescript
import { createClientLogger } from '@blyp/core/client';

const logger = createClientLogger({
  endpoint: '/inngest',
  connector: 'betterstack',
});
```

```typescript
import { createExpoLogger } from '@blyp/core/expo';

const logger = createExpoLogger({
  endpoint: 'https://api.example.com/inngest',
  connector: 'betterstack',
});
```

The browser and Expo connector does not send directly to Better Stack. It continues to send to Blyp's ingestion endpoint and Blyp forwards to Better Stack when the server connector is configured and ready. Browser and Expo apps do not use `@logtail/browser` directly. Workers are still out of scope for this connector.

---

## Sentry connector

Use Sentry when you want Blyp logs forwarded into Sentry Logs and, for `error` / `critical` `Error` payloads, into Sentry exceptions as well.

Configure `connectors.sentry`:

```typescript
export default {
  connectors: {
    sentry: {
      enabled: true,
      mode: 'auto',
      dsn: process.env.SENTRY_DSN,
      environment: process.env.SENTRY_ENVIRONMENT,
      release: process.env.SENTRY_RELEASE,
    },
  },
};
```

Static JSON config works too:

```json
{
  "connectors": {
    "sentry": {
      "enabled": true,
      "mode": "manual",
      "dsn": "https://public@example.ingest.sentry.io/1"
    }
  }
}
```

`mode: "auto"` forwards normal server-side Blyp logs to Sentry automatically. `mode: "manual"` keeps the regular Blyp logger local-only and lets you opt in with the Sentry subpath:

```typescript
import { createSentryLogger, createStructuredSentryLogger } from '@blyp/core/sentry';

const sentryLogger = createSentryLogger();
sentryLogger.info('manual sentry log');

const structured = createStructuredSentryLogger('checkout', {
  orderId: 'ord_123',
});
structured.info('manual start');
structured.emit({ status: 200 });
```

Browser and Expo loggers can request Sentry forwarding through the existing Blyp ingestion route:

```typescript
import { createClientLogger } from '@blyp/core/client';

const logger = createClientLogger({
  endpoint: '/inngest',
  connector: 'sentry',
});
```

```typescript
import { createExpoLogger } from '@blyp/core/expo';

const logger = createExpoLogger({
  endpoint: 'https://api.example.com/inngest',
  connector: 'sentry',
});
```

The browser and Expo Sentry connector does not send directly to Sentry. It continues to send to Blyp's ingestion endpoint and Blyp forwards to Sentry when the server connector is configured and ready. If your app already initialized Sentry, Blyp reuses the existing client instead of replacing it. Workers are still out of scope for this connector.

---

## HTTP connector

Use the HTTP connector when you want Blyp to forward logs to an arbitrary endpoint as `application/json`.

Configure one or more named targets in `connectors.http`:

```typescript
export default {
  connectors: {
    http: [
      {
        name: 'webhook',
        enabled: true,
        mode: 'auto',
        endpoint: 'https://logs.example.com/ingest',
        headers: {
          'x-api-key': process.env.LOGS_API_KEY!,
        },
        auth: process.env.LOGS_AUTH,
      },
      {
        name: 'audit',
        enabled: true,
        mode: 'manual',
        endpoint: 'https://audit.example.com/events',
      },
    ],
  },
};
```

Static JSON config works too:

```json
{
  "connectors": {
    "http": [
      {
        "name": "webhook",
        "enabled": true,
        "mode": "auto",
        "endpoint": "https://logs.example.com/ingest"
      }
    ]
  }
}
```

Notes:

- `enabled: true` is required for each HTTP target.
- `endpoint` must be an absolute `http://` or `https://` URL.
- Blyp always sends a `POST` request with `Content-Type: application/json` and `Accept: application/json`.
- If `headers.Authorization` is set, it wins over `auth`. Otherwise Blyp maps `auth` to the `Authorization` header.
- Custom methods, payload templates, and array batch bodies are out of scope for this connector.

`mode: "auto"` forwards normal server-side Blyp logs to every ready HTTP target automatically. `mode: "manual"` keeps the regular Blyp logger local-only and lets you opt in with the HTTP subpath:

```typescript
import { createHttpLogger, createStructuredHttpLogger } from '@blyp/core/http';

const httpLogger = createHttpLogger({
  name: 'webhook',
});
httpLogger.info('manual http log');

const structured = createStructuredHttpLogger('checkout', {
  orderId: 'ord_123',
}, {
  name: 'audit',
});
structured.info('manual start');
structured.emit({ status: 200 });
```

Each request body is wrapped JSON with top-level metadata plus the full sanitized Blyp log payload:

```json
{
  "timestamp": "2026-04-19T12:34:56.000Z",
  "level": "info",
  "message": "frontend rendered",
  "source": "server",
  "serviceName": "blyp-app",
  "target": "webhook",
  "metadata": {
    "type": "http_request",
    "caller": "src/app.ts:42",
    "groupId": "checkout",
    "traceId": "abc123",
    "http": {
      "method": "GET",
      "path": "/checkout",
      "statusCode": 200,
      "durationMs": 18
    }
  },
  "payload": {
    "timestamp": "2026-04-19T12:34:56.000Z",
    "level": "info",
    "message": "frontend rendered"
  }
}
```

Browser and Expo loggers can request named HTTP forwarding through the existing Blyp ingestion route:

```typescript
import { createClientLogger } from '@blyp/core/client';

const logger = createClientLogger({
  endpoint: '/inngest',
  connector: { type: 'http', name: 'webhook' },
});
```

```typescript
import { createExpoLogger } from '@blyp/core/expo';

const logger = createExpoLogger({
  endpoint: 'https://api.example.com/inngest',
  connector: { type: 'http', name: 'webhook' },
});
```

The browser and Expo HTTP connector does not send directly to the external target. It continues to send to Blyp's ingestion endpoint and Blyp forwards to the requested named HTTP target when the server connector is configured and ready. Workers are still out of scope for this connector.

---

## New Relic Connector

Blyp supports logs, optional native OpenTelemetry traces/metrics, custom events, direct metrics, browser and mobile agent bridges, and read-only account queries. Existing log forwarding remains compatible. See the [complete New Relic guide](connectors/newrelic.md) for credentials, SDK setup, request telemetry, runtime support, and migration examples. Infrastructure monitoring and general-purpose APM instrumentation remain owned by official agents.

Install the optional OpenTelemetry dependencies on your server:

```bash
bun add @opentelemetry/api-logs @opentelemetry/exporter-logs-otlp-http @opentelemetry/resources @opentelemetry/sdk-logs
```

```ts
// blyp.config.ts
import { defineConfig } from '@blyp/core';

export default defineConfig({
  connectors: {
    newrelic: {
      enabled: true,
      licenseKey: process.env.NEW_RELIC_LICENSE_KEY,
      region: 'us', // 'eu' or 'jp' for regional accounts
      serviceName: 'web-api',
      mode: 'auto',
    },
  },
});
```

Use a New Relic **ingest license key**, not a user API key. Blyp sends it in the `api-key` header and does not read environment variables automatically. Keep the key in server configuration. The default logs URL is `https://otlp.nr-data.net/v1/logs` (US), `https://otlp.eu01.nr-data.net/v1/logs` (EU), or `https://otlp.jp.nr-data.net/v1/logs` (JP); `endpoint` can override it with a full OTLP/HTTP logs URL for a proxy or collector. See [New Relic's OTLP requirements](https://docs.newrelic.com/docs/opentelemetry/best-practices/opentelemetry-otlp/).

The connector defaults to disabled. When enabled, it needs a nonempty key and a valid endpoint. `auto` forwards server records; `manual` sends only records explicitly written through the connector API. `connectors.delivery` provides the same optional delivery queue as other OTLP targets. `newrelic` is reserved as the OTLP target name while this preset is configured; avoid defining a second target with that name in `connectors.otlp`.

```ts
import { createNewRelicLogger, createStructuredNewRelicLogger } from '@blyp/core/newrelic';

const log = createNewRelicLogger();
log.child({ tenantId: 'tenant-1' }).info('order received', { orderId: 'ord-123' });
createStructuredNewRelicLogger('checkout', { orderId: 'ord-123' }).emit({ status: 200 });
await log.flush(); // flush before a short-lived process exits
```

Browser and Expo loggers send to your Blyp backend, which holds the license key:

```ts
import { createClientLogger } from '@blyp/core/client';

const log = createClientLogger({
  endpoint: '/inngest', // match the backend's client ingestion path
  connector: 'newrelic',
});
log.info('checkout opened');
```

For Expo, use `createExpoLogger` from `@blyp/core/expo`, the same `connector: 'newrelic'`, and an absolute backend URL. The ingestion response includes `x-blyp-newrelic-status: enabled` or `missing`. Client records are forwarded once when this selector is present.

Convex accepts the same `connectors.newrelic` configuration through `configureConvexLogger`. It uses isolate-safe HTTP export without installing OpenTelemetry packages. Existing Convex restrictions apply: remote export runs in actions/HTTP actions, and `otlp: false` disables remote exports.

In New Relic, query the service's logs:

```sql
SELECT * FROM Log WHERE `service.name` = 'web-api' SINCE 30 minutes ago
```

The log body contains the message. Attributes include `blyp.level`, `blyp.source`, `blyp.type`, `blyp.group_id`, `blyp.trace_id`, HTTP fields, and client session/page fields where available. `blyp.payload` holds the redacted record as JSON, including structured, auth, and AI context. New Relic attribute limits are applied before export and truncation is marked with `blyp.truncated`. Valid active OpenTelemetry trace/span context is captured when records are created and exported through native correlation fields.

## OTLP connector

Use OTLP when you want to forward Blyp logs to Grafana Cloud, Datadog, Honeycomb, Jaeger, Splunk, New Relic, or any OTLP-compatible backend.

Configure one or more named targets in `connectors.otlp`:

```typescript
export default {
  connectors: {
    otlp: [
      {
        name: 'grafana',
        enabled: true,
        mode: 'auto',
        endpoint: 'http://localhost:4318',
        headers: {
          'x-scope-orgid': process.env.GRAFANA_SCOPE_ID!,
        },
        auth: process.env.GRAFANA_AUTH,
      },
      {
        name: 'datadog',
        enabled: true,
        mode: 'manual',
        endpoint: 'https://http-intake.logs.datadoghq.com',
        headers: {
          'dd-api-key': process.env.DATADOG_API_KEY!,
        },
      },
      {
        name: 'honeycomb',
        enabled: true,
        mode: 'manual',
        endpoint: 'https://api.honeycomb.io',
        headers: {
          'x-honeycomb-team': process.env.HONEYCOMB_API_KEY!,
        },
      },
    ],
  },
};
```

Static JSON config works too:

```json
{
  "connectors": {
    "otlp": [
      {
        "name": "collector",
        "enabled": true,
        "mode": "auto",
        "endpoint": "http://localhost:4318"
      }
    ]
  }
}
```

Notes:

- `enabled: true` is required for each OTLP target.
- `endpoint` must be an absolute `http://` or `https://` URL.
- Blyp passes `endpoint` directly to the OpenTelemetry HTTP exporter. Collector base URLs such as `http://localhost:4318` are valid.
- If `headers.Authorization` is set, it wins over `auth`. Otherwise Blyp maps `auth` to the `Authorization` header.

`mode: "auto"` forwards normal server-side Blyp logs to every ready OTLP target automatically. `mode: "manual"` keeps the regular Blyp logger local-only and lets you opt in with the OTLP subpath:

```typescript
import { createOtlpLogger, createStructuredOtlpLogger } from '@blyp/core/otlp';

const otlpLogger = createOtlpLogger({
  name: 'grafana',
});
otlpLogger.info('manual otlp log');

const structured = createStructuredOtlpLogger('checkout', {
  orderId: 'ord_123',
}, {
  name: 'honeycomb',
});
structured.info('manual start');
structured.emit({ status: 200 });
```

Browser and Expo loggers can request named OTLP forwarding through the existing Blyp ingestion route:

```typescript
import { createClientLogger } from '@blyp/core/client';

const logger = createClientLogger({
  endpoint: '/inngest',
  connector: { type: 'otlp', name: 'grafana' },
});
```

```typescript
import { createExpoLogger } from '@blyp/core/expo';

const logger = createExpoLogger({
  endpoint: 'https://api.example.com/inngest',
  connector: { type: 'otlp', name: 'grafana' },
});
```

The browser and Expo OTLP connectors do not send directly to Grafana, Datadog, or other OTLP backends. They continue to send to Blyp's ingestion endpoint and Blyp forwards to the requested named OTLP target when the server connector is configured and ready. Workers are still out of scope for this connector.

---

## Framework integrations

### Elysia

```typescript
import { Elysia } from 'elysia';
import { createLogger } from '@blyp/core/elysia';

const app = new Elysia()
  .use(createLogger({
    level: 'debug',
    autoLogging: true,
    customProps: ({ blypTraceId }) => ({ requestId: blypTraceId })
  }))
  .get('/', () => 'Hello World')
  .get('/users', () => ({ users: [] }))
  .listen(3000);
```

Register Blyp before authentication hooks and routes. Blyp reads the returned HTTP response, so a sign-in handler that returns `new Response('Slow down', { status: 429 })` logs a 429 even when `set.status` is still 200. A JSON body such as `{ status: 429 }` alone does not set the HTTP status. You can leave response handling to your application.

By default, automatic request and error lines show custom fields returned by `customProps`, even with `file: { enabled: false }`. Pretty output appends the redacted fields on the same line. With `pretty: false`, Pino puts them under `data`. For automatic HTTP lines, `consoleCustomProps` selects top-level keys. Use `[]` to hide them all. The selection leaves files, connector records and explicit structured logs unchanged.

#### Share a request ID with an existing Pino logger

For console-only logging, add the mixin once where you create your application logger. Register the plugin before your routes. Existing calls to that Pino instance can stay as they are.

```typescript
import { Elysia } from 'elysia';
import { createLogger, getActiveRequestTraceId } from '@blyp/core/elysia';
import pino from 'pino';

const log = pino({
  mixin() {
    const requestId = getActiveRequestTraceId();
    return requestId ? { requestId } : {};
  },
});

const plugin = createLogger({
  pretty: false,
  file: { enabled: false },
  requestDetails: 'minimal',
  customProps: ({ blypTraceId }) => ({ requestId: blypTraceId }),
  consoleCustomProps: ['requestId'],
});

const app = new Elysia().use(plugin).get('/account', () => {
  log.info('Loading account');
  return 'ok';
});
```

Search for the value of the `x-blyp-trace-id` response header. It appears in `data.requestId` on Blyp's JSON access line and in `requestId` on Pino lines from the same request. The helper reads the active async context and returns `undefined` outside it. If the app already assigns IDs, use the same source in both loggers to avoid recording two IDs. When OpenTelemetry supplies an active trace, several requests may share its trace ID.

For high-volume access logs, `requestDetails: 'minimal'` can offset the extra bytes of the ID by omitting the caller field in the console. Actual savings depend on the caller path, ID length and output format.

Minimal records keep the method, path, status, timing, trace context, custom fields and error details. They omit the automatic header snapshot, IP, user agent, other client details and logger call site. Use the default `'full'` if downstream queries rely on those fields. Manual logs still capture the caller. Separate exception reporting integrations can collect their own request metadata.

By default, `requestSampleRate` is `1`. Set it to `0.1` to keep about one in ten automatic 2xx records. Sampling applies to console, storage and automatic forwarding. Redirects, errors, explicit logs and structured events still follow their usual logging rules. A sampled-out success leaves no access log to look up by request ID. Use the default when every request must be traceable.

To compare [file writer options](#file-writer-options), run `bun scripts/benchmark-elysia-logging.ts` in the SDK checkout. Pass profile names to run a subset, such as `full isolated minimal`. The benchmark runs five Bun processes with 3,000 in-process requests each, including 150 HTTP errors overall. It discards stdout and measures through shutdown. It verifies unique request IDs, error records and archive readability. Sampled runs check the observed rate and every error ID.

The table reports medians over five runs. `requestsMs` ends after the final after-response hooks and `totalMs` includes draining queued work. `p99BatchMs` measures batches of 50 requests. `peakMiB` is the highest observed RSS of any single process at batch boundaries. Compare `minimal-plain` with `pino-plain` for an uncompressed, unrotated reference. Pino writes a basic access record per request and omits Blyp tracing, redaction and the second error file.

### Hono

```typescript
import { Hono } from 'hono';
import { createLogger } from '@blyp/core/hono';

const app = new Hono();

app.use('*', createLogger({
  level: 'info',
  clientLogging: true,
}));

app.get('/posts', (c) => {
  c.get('blypLog').info('loaded posts');
  return c.json({ ok: true });
});
```

### HyperJS

Try the [interactive HyperJS demo](../examples/hyperjs/README.md) to compare responses with their Blyp records across 14 scenarios.

Register Blyp on the root [Hyper](https://hyperjs.ai/docs) app. This adapter runs on Bun. Hyper generates `@hyper/core` inside your app, so the only additional package you need is `@blyp/core`.

```typescript
// src/app.ts
import { Hyper, ok } from '@hyper/core';
import { createLogger, type HyperLoggerContext } from '@blyp/core/hyperjs';

declare module '@hyper/core' {
  interface AppContext extends HyperLoggerContext {}
}

export default new Hyper()
  .use(createLogger({
    ignorePaths: ['/health'],
    customProps: ({ route }) => ({ route: route?.path }),
  }))
  .get('/health', 'ok')
  .get('/orders/:id', ({ ctx, params }) => {
    ctx.blypLog.info('Loaded order', { orderId: params.id });
    return ok({ id: params.id, traceId: ctx.blypTraceId });
  });
```

If you configured a different Hyper alias, use it in both the import and the module declaration. The declaration types the fields Blyp adds to `ctx`. You can omit it when you only need automatic logging.

- `createLogger` and `createHyperLogger` are the same factory. The plugin logs the final status and pathname, including thrown errors, 404s and 405s. It adds `x-blyp-trace-id` to the response and leaves Hyper in charge of formatting the body.
- In handlers, `ctx.blypLog` and the root `createStructuredLog()` helper share the request trace and resolved auth. Calling `.emit()` replaces the automatic request record. `ctx.blypStartTime` is the start time from `performance.now()`.
- By default, Blyp accepts client logs on unmatched `POST /inngest` requests. An existing matching route takes priority. Use `clientLogging: false` to disable ingestion or configure `clientLogging.path` and `clientLogging.validate`. This endpoint runs in Hyper's [onNotFound hook](https://hyperjs.ai/docs/middleware), outside route middleware.
- To avoid duplicate access logs in a template that already uses `@hyper/log`, remove that plugin or set `autoLogging: false` and `logErrors: false` in Blyp.

### Express

```typescript
import express from 'express';
import {
  createLogger,
  createExpressErrorLogger,
} from '@blyp/core/express';

const app = express();

app.use(createLogger({
  level: 'info',
  clientLogging: true,
}));

app.get('/posts', (req, res) => {
  req.blypLog.info('loaded posts');
  res.json({ ok: true });
});

app.use(createExpressErrorLogger());
app.use((error, _req, res, _next) => {
  res.status(500).json({ message: error.message });
});
```

### Fastify

```typescript
import Fastify from 'fastify';
import { createLogger } from '@blyp/core/fastify';

const app = Fastify();

await app.register(createLogger({
  level: 'info',
}));

app.get('/posts', async (request) => {
  request.blypLog.info('loaded posts');
  return { ok: true };
});
```

### NestJS

```typescript
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { logger } from '@blyp/core';
import { createLogger, BlypModule } from '@blyp/core/nestjs';

@Module({
  imports: [BlypModule.forRoot()],
})
class AppModule {}

createLogger({
  level: 'info',
  clientLogging: true,
});

const app = await NestFactory.create(AppModule);
await app.listen(3000);

logger.info('nest app booted');
```

Call `createLogger(...)` before `NestFactory.create(...)`. `BlypModule` wires HTTP request/error logging for both Nest Express and Nest Fastify, and regular application logs continue to use the root `logger` export.

### Next.js App Router

```typescript
import { createLogger } from '@blyp/core/nextjs';

const nextLogger = createLogger({
  level: 'info',
});

export const GET = nextLogger.withLogger(async (_request, _context, { log }) => {
  log.info('loaded posts');
  return Response.json({ ok: true });
});

// app/inngest/route.ts
export const POST = nextLogger.clientLogHandler;
```

### Farm.js

Install Blyp alongside Farm and register the plugin once:

```typescript
// farm.config.ts
import { defineConfig } from '@farm.js/core';
import { blypPlugin } from '@blyp/core/farmjs';

export default defineConfig({
  plugins: [
    blypPlugin({
      level: 'info',
      telemetry: {
        events: 'curated',
        browser: {
          sampleRate: 0.1,
        },
      },
    }),
  ],
});
```

Use the request-aware Farm logger from server pages, API routes, middleware, and server actions:

```typescript
import { logger } from '@blyp/core/farmjs';

export async function GET() {
  logger.info('loaded products');

  const checkout = logger.createStructuredLog('checkout', {
    cartId: 'cart_123',
  });
  checkout.info('validated cart');
  checkout.emit();

  return Response.json({ ok: true });
}
```

The plugin adds `x-blyp-trace-id` to responses, reuses an incoming Blyp trace or active Farm/OpenTelemetry trace when available, and associates handler logs with the same request. Structured emits suppress the automatic HTTP record, matching the other promise-based framework adapters.

`telemetry.events` accepts:

- `'curated'` (default): server/build milestones, route summaries, validation and not-found events, warnings, and errors.
- `'all'`: every non-request Farm event. Farm `request.*` events remain excluded because Blyp emits richer `http_request` and `http_error` records.
- A `FarmEventType[]`: an explicit allowlist.
- `false`: no Farm event forwarding.

Browser telemetry is enabled by default. It records completed hydration and navigation timing, browser/hydration/navigation errors, and allowlisted Web Vital-style performance entries. Non-error events are sampled once per page session at 100% in development and 10% in production; errors are never sampled out. Disable or customize it with:

```typescript
blypPlugin({
  telemetry: {
    browser: {
      hydration: false,
      navigation: true,
      performance: true,
      errors: true,
      sampleRate: 0.25,
      connector: { type: 'otlp', name: 'browser' },
    },
  },
});
```

Farm browser events post to Blyp's configured `clientLogging.path` (default `/inngest`), which the plugin handles without a separate API route. Browser lifecycle payloads include pathnames, route patterns, timings, deployment/navigation identifiers, and normalized errors. Query strings, hashes, titles, referrers, request bodies, route data, and arbitrary resource URLs are omitted. Normal Blyp redaction, retries, connector forwarding, and beacon fallback still apply.

The Farm.js adapter currently supports Node and Bun presets. Known edge-only presets fail during configuration with an explicit error instead of bundling Node-only logger behavior.

### React Router

```typescript
import { createLogger } from '@blyp/core/react-router';

const reactRouterLogger = createLogger({
  level: 'info',
});

export const middleware = [reactRouterLogger.middleware];

export async function loader({ context }: { context: Record<string, unknown> }) {
  reactRouterLogger.getLogger(context).info('loaded route');
  return Response.json({ ok: true });
}

// app/routes/inngest.ts
export async function action({ request }: { request: Request }) {
  return reactRouterLogger.clientLogHandler(request);
}
```

### TanStack Start

```typescript
import { createLogger } from '@blyp/core/tanstack-start';

const tanstackLogger = createLogger({
  level: 'info',
});

export const requestMiddleware = tanstackLogger.requestMiddleware;

// In a server route mounted at /inngest
export const POST = tanstackLogger.clientLogHandlers.POST;
```

### SolidStart

```typescript
import { createMiddleware } from '@solidjs/start/middleware';
import { createLogger } from '@blyp/core/solid-start';

const solidLogger = createLogger({
  level: 'info',
});

export default createMiddleware(solidLogger.middleware);

// src/routes/inngest.ts
export const POST = solidLogger.clientLogHandler;
```

Inside middleware and API routes, use `event.locals.blypLog`. In other server-side Solid contexts, use `getRequestEvent()?.locals.blypLog`.

### Astro

```typescript
import { createLogger } from '@blyp/core/astro';

const astroLogger = createLogger({
  level: 'info',
});

export const onRequest = astroLogger.onRequest;

// src/pages/inngest.ts
export const POST = astroLogger.clientLogHandler;
```

### SvelteKit

```typescript
import { createLogger } from '@blyp/core/sveltekit';

const svelteLogger = createLogger({
  level: 'info',
});

export const handle = svelteLogger.handle;

// src/routes/inngest/+server.ts
export const POST = svelteLogger.clientLogHandler;
```

### Nitro

```typescript
import { createLogger } from '@blyp/core/nitro';

const nitroLogger = createLogger({
  level: 'info',
});

// server/plugins/blyp.ts
const plugin = nitroLogger.plugin;
export default plugin;

// server/api/inngest.post.ts
const clientLogHandler = nitroLogger.clientLogHandler;
export default clientLogHandler;
```

### Nuxt

```typescript
import { createLogger } from '@blyp/core/nuxt';

const nuxtLogger = createLogger({
  level: 'info',
});

// server/plugins/blyp.ts
const serverPlugin = nuxtLogger.serverPlugin;
export default serverPlugin;

// server/api/inngest.post.ts
const clientLogHandler = nuxtLogger.clientLogHandler;
export default clientLogHandler;
```

Nuxt reuses the Nitro request lifecycle internally, so request-scoped `blypLog` behavior matches the Nitro adapter.

### Cloudflare Workers

```typescript
import { initWorkersLogger, createWorkersLogger } from '@blyp/core/workers';

initWorkersLogger({
  env: { service: 'my-worker' },
});

export default {
  async fetch(request: Request): Promise<Response> {
    const log = createWorkersLogger(request);

    log.set({ action: 'handle_request' });

    const response = Response.json({ ok: true });
    log.emit({ response });

    return response;
  },
};
```

Error emission stays manual:

```typescript
const log = createWorkersLogger(request);

try {
  // handler work
} catch (error) {
  log.emit({ error });
  throw error;
}
```

The Workers integration is console-based. It does not use file logging, does not read project config files, and does not include client-log ingestion in this first version. Use the subpath import `@blyp/core/workers`.

### Convex

Convex's default runtime is an isolate, not Node or Bun. With `convex@1.39.0` or newer, import `@blyp/core/convex` instead of the root logger so Convex does not bundle pino, filesystems, or the OpenTelemetry Node SDK. Blyp uses the `node:async_hooks` compatibility API that Convex provides in its default runtime to keep `logger.wrap()` context isolated across concurrent calls.

Use the default logger in queries, mutations, and actions. Keep importing `mutation` / `query` / `action` from your generated `./_generated/server` module — Blyp does not re-export those builders.

```typescript
import { mutation } from './_generated/server';
import { v } from 'convex/values';
import { logger } from '@blyp/core/convex';

export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    logger.info('send started', { body: args.body });
  },
});
```

In a monorepo, share `blyp.config.ts` with the HTTP API. Import `defineConfig` from `@blyp/core/config` so Convex can load that file, then pass the object into `configureConvexLogger()`:

```typescript
// blyp.config.ts
import { defineConfig } from '@blyp/core/config';

export default defineConfig({
  destination: 'file',
  connectors: {
    posthog: {
      enabled: true,
      projectKey: process.env.POSTHOG_PROJECT_KEY,
    },
    sentry: {
      enabled: true,
      dsn: process.env.SENTRY_DSN,
    },
    otlp: [
      {
        name: 'grafana',
        endpoint: process.env.GRAFANA_OTLP_ENDPOINT,
        auth: process.env.GRAFANA_OTLP_AUTH,
      },
    ],
  },
});
```

```typescript
// convex/logger.ts
import blypConfig from '../blyp.config';
import { configureConvexLogger, logger } from '@blyp/core/convex';

configureConvexLogger(blypConfig);

export { logger };
```

Convex-only setup can pass vendor objects directly:

```typescript
configureConvexLogger({
  serviceName: 'api',
  posthog: {
    projectKey: process.env.POSTHOG_PROJECT_KEY,
  },
  axiom: {
    token: process.env.AXIOM_TOKEN,
    dataset: process.env.AXIOM_DATASET,
  },
  sentry: {
    dsn: process.env.SENTRY_DSN,
  },
});
```

Convex uses `level`, `redact`, and isolate-safe HTTP export for `posthog`, `axiom`, `betterstack`, `sentry`, `databuddy`, `http`, and auto `connectors.otlp` targets. File logging, database destinations, delivery queues, client ingestion, and vendor exception SDKs are ignored with a one-time warning. Without a remote sink, Convex stays console-only and warns once.

`createConvexLogger()` is only for a second instance (tests, another service name, or a different OTLP endpoint). `logger.child({ function: 'messages:send' })` adds bindings without creating a new logger.

There are two supported remote-delivery modes:

- **Direct mode:** queries and mutations write structured `console.*` records (Convex dashboard / `npx convex logs`), while actions and HTTP actions can also use Blyp's configured HTTP/OTLP sinks. Bind `ctx` so Blyp can tell deterministic functions from actions.
- **Unified Convex Pro mode:** configure a Convex Log Stream to send console events from queries, mutations, actions, and HTTP actions to Axiom, Datadog, PostHog, or a custom webhook. Set `otlp: false` on the Convex logger so action records are not delivered once by Blyp and again by the Log Stream. Log Streams are configured in the Convex dashboard and require a Convex Pro plan.

Direct mode for an action looks like this:

```typescript
import { action } from './_generated/server';
import { v } from 'convex/values';
import { logger } from '@blyp/core/convex';

export const importFeed = action({
  args: { url: v.string() },
  handler: logger.wrap(async (ctx, args) => {
    logger.info('import started', { url: args.url });
    // ...
  }),
});
```

`wrap` does not wrap Convex's `action` helper. It wraps your handler: it binds `ctx` for that call and `await`s OTLP `flush()` when the handler is an action. If you keep a stock handler, call `logger.bind(ctx)` and `await logger.flush()` yourself at the end of actions.

For unified Log Stream delivery, disable Blyp's direct exporters while keeping the same structured console output:

```typescript
configureConvexLogger({
  ...blypConfig,
  otlp: false,
});
```

This adapter does not write Convex tables or file storage, and does not ingest Convex Pro log streams itself. Use the subpath import `@blyp/core/convex`.

---

## Advanced configuration

### Type-safe config files

Blyp bootstraps `blyp.config.ts` for new projects. Use `defineConfig()` when you want editor autocomplete and config validation while keeping the export runtime-simple:

```typescript
import { defineConfig } from '@blyp/core';

export default defineConfig({
  level: 'info',
  connectors: {
    posthog: {
      enabled: true,
      mode: 'auto',
    },
  },
});
```

If you prefer `satisfies`, Blyp also exports `BlypUserConfig`:

```typescript
import type { BlypUserConfig } from '@blyp/core';

export default {
  clientLogging: {
    path: '/inngest',
  },
} satisfies BlypUserConfig;
```

`blyp.config.json` remains supported for static config, but TypeScript config is the recommended path when you want autocomplete, environment variables, regexes, or runtime adapters.

### Runtime overrides

```typescript
import { createLogger } from '@blyp/core/elysia';

const logger = createLogger({
  level: 'info',
  autoLogging: {
    ignore: (ctx) => ctx.path === '/health'
  },
  clientLogging: {
    path: '/inngest',
    validate: ({ request }) => {
      return request.headers.get('x-blyp-client') === 'web';
    },
    enrich: ({ request }) => ({
      requestId: request.headers.get('x-request-id')
    })
  },
  file: {
    rotation: {
      maxSizeBytes: 10 * 1024 * 1024,
      maxArchives: 5,
      compress: true
    }
  },
  customProps: (ctx) => ({
    userId: ctx.headers['user-id'],
    ip: ctx.request.headers.get('x-forwarded-for'),
    userAgent: ctx.request.headers.get('user-agent')
  }),
  logErrors: true
});
```

---

## Frontend + Backend log sync

```typescript
import { Elysia } from 'elysia';
import { createLogger } from '@blyp/core/elysia';

const app = new Elysia()
  .use(createLogger({
    // clientLogging is enabled by default
  }))
  .listen(3000);
```

Enabling `clientLogging` writes accepted browser events into the same Blyp log stream as your backend logs. Programmatic router integrations auto-register `POST /inngest`; file-based integrations expose an explicit handler helper for the configured path. Client-originated records are tagged with `type: 'client_log'` and `source: 'client'`.

You can change the default client ingestion path globally in `blyp.config.ts`:

```typescript
import { defineConfig } from '@blyp/core';

export default defineConfig({
  clientLogging: {
    enabled: true,
    path: '/inngest',
  },
});
```

Set `"enabled": false` to disable the auto-registered ingestion route.

---

## Runtime detection

```typescript
import { runtime } from '@blyp/core';

console.log(`Running on: ${runtime.type}`); // 'bun' or 'node'
console.log(`Is Bun: ${runtime.isBun}`);
console.log(`Is Node: ${runtime.isNode}`);

// Use runtime-specific optimizations
if (runtime.isBun) {
  console.log('Using Bun optimizations');
} else {
  console.log('Using Node.js fallbacks');
}
```

---

## Color utilities

```typescript
import {
  getMethodColor, 
  getStatusColor, 
  getColoredLevel 
} from '@blyp/core';

// Color HTTP methods
console.log(getMethodColor('GET'));    // Green GET
console.log(getMethodColor('POST'));   // Blue POST
console.log(getMethodColor('DELETE')); // Red DELETE

// Color status codes
console.log(getStatusColor(200)); // Green 200
console.log(getStatusColor(404)); // Red 404
console.log(getStatusColor(500)); // Magenta 500

// Color log levels
console.log(getColoredLevel('info'));    // Blue INFO
console.log(getColoredLevel('success')); // Green SUCCESS
console.log(getColoredLevel('error'));   // Red ERROR
```

---

## Configuration reference

### Server Logger Config

```typescript
interface ServerLoggerConfig<Context> {
  level?: 'error' | 'critical' | 'warning' | 'info' | 'success' | 'debug' | 'table';
  pretty?: boolean;
  logDir?: string;
  file?: {
    enabled?: boolean;
    dir?: string;
    archiveDir?: string;
    maxPendingBytes?: number;
    workerId?: string;
    persistent?: boolean;
    worker?: boolean;
    format?: 'ndjson';
    rotation?: {
      enabled?: boolean;
      maxSizeBytes?: number;
      maxArchives?: number;
      compress?: boolean;
    };
  };
  autoLogging?: boolean | { ignore?: (ctx: Context) => boolean };
  customProps?: (ctx: Context) => Record<string, unknown>;
  consoleCustomProps?: readonly string[];
  requestDetails?: 'full' | 'minimal';
  requestSampleRate?: number;
  logErrors?: boolean;
  clientLogging?: boolean | {
    path?: string;
    validate?: (ctx: Context, payload: ClientLogEvent) => boolean | Promise<boolean>;
    enrich?: (ctx: Context, payload: ClientLogEvent) => Record<string, unknown> | Promise<Record<string, unknown>>;
  };
}

interface ClientLoggerConfig {
  endpoint?: string;
  headers?: Record<string, string>;
  credentials?: RequestCredentials;
  localConsole?: boolean;
  remoteSync?: boolean;
  metadata?: Record<string, unknown> | (() => Record<string, unknown>);
  pageContext?: 'full' | 'path-only';
  delivery?: RemoteDeliveryConfig;
}

interface RemoteDeliveryConfig {
  maxRetries?: number; // default 3
  retryDelayMs?: number; // default 5000
  maxQueueSize?: number; // default 100
  warnOnFailure?: boolean; // default true
  onSuccess?: (ctx: RemoteDeliverySuccessContext) => void;
  onRetry?: (ctx: RemoteDeliveryRetryContext) => void;
  onFailure?: (ctx: RemoteDeliveryFailureContext) => void;
  onDrop?: (ctx: RemoteDeliveryDropContext) => void;
}
```

---

## Log levels

- `error` (0) - Error messages
- `critical` (1) - Critical system errors
- `warning` (2) - Warning messages
- `info` (3) - General information
- `success` (4) - Success messages
- `debug` (5) - Debug information
- `table` (6) - Table data logging

---

## HTTP request logging

Keep `customProps` synchronous. If the callback throws, Blyp warns once and writes the basic request record without the callback fields. Blyp reserves `type`, `method`, `url`, `statusCode` and `responseTime` on automatic HTTP records. Use distinct names for application fields. Server adapters apply `requestSampleRate` before invoking `customProps` for automatic access lines, so sampled-out successes skip the callback.

All server integrations automatically log HTTP requests with:
- Colored HTTP methods (GET, POST, PUT, PATCH, DELETE)
- Status codes with appropriate colors
- Response times
- Request paths
- Custom arrows for different methods (→, ←, ×)

Example output:

```
[2025-09-20 16:15:43] INFO PUT ← 200 /api/users
[2025-09-20 16:15:43] ERROR GET → 404 /api/not-found
```

---

## Storageless ingestion

Set `destination: 'none'` on a server logger or in `blyp.config.ts` to deliver logs through connectors without local persistence. This disables file logging, database logging, and the durable connector queue, even if those settings are enabled elsewhere. It also skips config and `.gitignore` bootstrap writes. At least one connector must be enabled and have its required credentials or a valid HTTP/OTLP endpoint; otherwise initialization throws. Install the selected connector's optional peer dependencies.

For example, on a Hono server:

```typescript
import { Hono } from 'hono';
import { createHonoLogger } from '@blyp/core/hono';

const app = new Hono();
app.use('*', createHonoLogger({
  destination: 'none',
  connectors: {
    otlp: [{
      name: 'collector',
      enabled: true,
      endpoint: 'http://localhost:4318/v1/logs',
    }],
  },
}));
```

The client must select a configured connector for each ingested event:

```typescript
import { createClientLogger } from '@blyp/core/client';

const log = createClientLogger({
  endpoint: '/inngest',
  connector: { type: 'otlp', name: 'collector' },
});
log.info('Page loaded');
```

Storageless ingestion returns `400` when the client omits its connector and `503` when the selected connector is disabled, missing credentials, or unknown. A ready target returns `204` after accepting the event for forwarding; this is not a backend delivery receipt. Manual connectors can receive explicitly selected client events; automatic connectors also receive server logs. Adapters that flush at request boundaries also flush pending connectors in this mode. Standalone applications should await `logger.flush()` or `logger.shutdown()` before exiting. Delivery remains best effort within the process lifetime, with no disk retry queue. Console logging still follows the normal logger settings.

## File logging

Logs are automatically written to `logs/`:
- `log.ndjson` - Active combined log stream
- `log.error.ndjson` - Active error and critical log stream
- `archive/*.ndjson.gz` - Rotated gzip archives

Client-ingested events are written into the same `log.ndjson` stream, with the original client payload stored under `data`.

Blyp queues writes in memory and appends batches asynchronously. It checks the active file size before appending and streams gzip compression after rotation. Workers on the same machine in the same process ID namespace can share a local log directory when they use the same rotation settings and this version of the writer. They coordinate appends and rotation with a temporary lock directory per stream. Each worker preserves the order of its own records. Archive retention follows the rotation timestamp and sequence number in the filename, even if an older gzip finishes later.

Call `await logger.flush()` before reading files. During graceful shutdown, stop accepting requests, let handlers finish, then await `logger.shutdown()` in each worker. Elysia users should keep the plugin instance and await `plugin.decorator.log.shutdown()` to include deferred request logs. Check the returned status before exiting. A timeout or abrupt exit can lose queued records.

Both methods wait for Blyp's JSON and pretty console writes. The `console` result covers the local stream write callbacks. A downstream log collector may still be processing those bytes. The default timeout is five seconds. Pass `{ timeoutMs: 15000 }` for a longer shutdown window.

After 30 seconds, the next writer checks the owner process before reclaiming an abandoned lock. If the process is still alive or its status cannot be determined, the writer waits. Use separate directories for containers with independent process ID namespaces. An interrupted compression can leave a `.ndjson.pending` file containing the original NDJSON and a partial `.gz.tmp` file. Check for a completed `.gz` archive before recovering the original file.

Each stream buffers up to 16 MiB per logger by default. Set `file.maxPendingBytes` to tune this limit. If a record would exceed the limit, Blyp drops that file write, warns and reports a failed flush. Console output and other destinations continue independently.

Defaults:
- Rotation is enabled
- Each active file rotates at `10 MB`
- Each stream keeps `5` archives
- Old archives are gzip-compressed by default

Example configuration:

```typescript
import { createStandaloneLogger } from '@blyp/core';

const logger = createStandaloneLogger({
  pretty: true,
  file: {
    rotation: {
      maxSizeBytes: 5 * 1024 * 1024,
      maxArchives: 3,
      compress: true
    }
  }
});
```

### Multiple workers writing to stdout

If your process manager already collects a separate pipe per worker, keep that setup. Multiple processes inheriting one stdout pipe can interleave bytes and corrupt JSON. When you manage the workers yourself, pipe each worker's stdout separately and call `forwardWorkerLogs` in one parent. It forwards complete newline-terminated records and waits for the destination between chunks. An incomplete final line rejects the promise.

```typescript
import { spawn } from 'node:child_process';
import { forwardWorkerLogs } from '@blyp/core/standalone';

const workers = Array.from({ length: 5 }, () => spawn(process.execPath, ['server.js'], {
  stdio: ['ignore', 'pipe', 'inherit'],
}));
await Promise.all(workers.map(worker => forwardWorkerLogs(worker.stdout)));
```

Use `pretty: false` for one JSON record per line. The default destination is the parent's stdout. A Bun subprocess with `stdout: 'pipe'` can also pass its stdout stream directly. Give each process its own port or use your runtime's existing worker supervisor for request routing.

### File writer options

The default writer shares the active files, opens them per batch and runs in the application process. All three options below are independent and off by default.

- Set `file.workerId` to a unique, stable slot such as `'2'` in each application worker. This worker writes `logs/worker-2/log.ndjson`, `logs/worker-2/log.error.ndjson` and its own archives. A custom archive directory also gets a `worker-2` subdirectory. IDs accept 1–64 ASCII letters, digits, underscores or hyphens. Collect all worker directories and budget retention per worker. Reusing a slot across restarts avoids accumulating directories.
- Set `file.persistent: true` to reuse open file handles. Blyp checks the file identity before each batch and reopens the handle if another writer rotated the file. Shutdown closes both handles. This can cost more than reopening per batch on some filesystems.
- Set `file.worker: true` to try a dedicated thread for file serialization, writing and compression. The application still builds and redacts records, writes to Pino and forwards to connectors. Each logger starts an extra thread. Its transfer queue is limited to 4,096 records in addition to the file byte limit. Overflow drops new file records and reports a failed flush. Use a long-lived logger and await shutdown. Keep the SDK's `dist` layout for unbundled installs. If you bundle the SDK, copy `dist/file-worker.js` beside the compiled module that contains the logger, which may be a shared chunk.

```typescript
// Assign WORKER_ID separately to each process, for example 0 through 4.
const plugin = createLogger({
  pretty: false,
  file: { workerId: process.env.WORKER_ID },
  customProps: ({ blypTraceId }) => ({ requestId: blypTraceId }),
});
```

### Reading stored logs

```typescript
import { readLogFile } from '@blyp/core';

const pretty = await readLogFile('logs/log.ndjson');
const records = await readLogFile('logs/archive/log.20260309T101530Z.ndjson.gz', {
  format: 'json',
  limit: 100
});
```

### Migration note

- `log.txt` was replaced by `log.ndjson`
- `log.error.txt` was replaced by `log.error.ndjson`
- rotated history now lives under `logs/archive/`

---

## Performance

- **100 log calls**: ~3ms execution time
- **Runtime detection**: Cached for performance
- **Color functions**: Optimized for speed
- **File operations**: Efficient Bun/Node.js adapters

- [S3 storage and Studio](connectors/s3.md): compressed batches, optional spooling, provider setup, and bounded production reads.
