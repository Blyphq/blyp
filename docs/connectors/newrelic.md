# New Relic

Blyp supports server logs, OpenTelemetry traces and metrics, custom events, direct HTTP metrics, native browser/mobile agent bridges, and read-only account queries. Every monitoring capability is opt-in. Existing log configuration and `connector: 'newrelic'` backend forwarding remain supported.

## Choose the right credentials

| Capability | Credentials | Entry point |
| --- | --- | --- |
| Server logs | Ingest license key | `@blyp/core/newrelic` |
| Server traces and metrics | Ingest license key | `@blyp/core/newrelic/telemetry` |
| Custom events | Account ID + ingest license key | `@blyp/core/newrelic/http` or `/telemetry` |
| Direct Metric API | Ingest license key | `@blyp/core/newrelic/http` |
| Browser agent | Browser key + application ID + loader configuration | `@blyp/core/newrelic/browser` |
| React Native agent | Android/iOS app tokens | `@blyp/core/newrelic/mobile` |
| Account discovery, NRQL, entities | User API key; account ID for scoped operations | `@blyp/core/newrelic/api` |

Account IDs identify accounts; they do not authenticate requests. License keys cannot replace user API keys for NerdGraph. Browser keys are distinct from server ingest license keys. Mobile app tokens identify native applications. See [New Relic API keys](https://docs.newrelic.com/docs/apis/intro-apis/new-relic-api-keys/).

Keep ingest/user keys on the server. Browser and mobile helpers take separate configurations and do not read server environment variables. Native app tokens belong in the official SDK setup; source-map upload user keys belong in build environments.

## Server logs

Install the optional log dependencies:

```sh
bun add @opentelemetry/api @opentelemetry/api-logs@0.206 \
  @opentelemetry/exporter-logs-otlp-http@0.206 \
  @opentelemetry/resources@2 @opentelemetry/sdk-logs@0.206
```

```ts
import { defineConfig } from '@blyp/core';

export default defineConfig({
  connectors: {
    newrelic: {
      enabled: true,
      licenseKey: process.env.NEW_RELIC_LICENSE_KEY,
      accountId: process.env.NEW_RELIC_ACCOUNT_ID, // optional for logs
      region: 'us', // 'us', 'eu', or 'jp'
      serviceName: 'checkout-api',
      environment: 'production',
      serviceVersion: '2026.10.14',
      serviceNamespace: 'commerce',
      resourceAttributes: { team: 'checkout' },
      logs: { batchSize: 100, exportIntervalMs: 1000, timeoutMs: 5000 },
    },
  },
});
```

Auto mode forwards ordinary, structured, request, auth, and AI log records. Manual mode forwards only calls to connector-specific loggers:

```ts
import { createNewRelicLogger } from '@blyp/core/newrelic';

const log = createNewRelicLogger();
log.child({ tenant: 'example' }).info('checkout started', { orderId: 'ord-123' });
const result = await log.flush({ timeoutMs: 5000 });
if (result.status !== 'delivered') console.warn(result.status);
await log.shutdown();
```

The connector defaults to disabled. An enabled log destination needs a nonempty license key and a valid URL, independently of other capabilities. The `newrelic` target name is reserved while the preset is configured.

Standalone `createStructuredNewRelicLogger()` instances own one record. They initialize their sender lazily and release their private queue/provider after `emit()`, including after failed delivery. Await their `flush()` or `shutdown()` to inspect the result. Fluent calls such as `set()` and `info()` preserve these methods. Structured logs created through a reusable logger’s `createStructuredLog()` share that logger’s lifecycle instead.

The legacy `endpoint` remains the complete OTLP logs URL. `logs.endpoint` takes precedence. Changing the log endpoint never changes trace, metric, event, or account API endpoints. US, EU and JP routes are selected independently.

OTLP/HTTP JSON remains the default for compatibility. To use protobuf, install the pinned serializer and choose the protocol explicitly:

```sh
bun add @opentelemetry/otlp-transformer@0.206.0
```

```ts
logs: { protocol: 'http/protobuf' }
```

Both formats use gzip and bounded batches. `logs.transport: 'log-api'` selects New Relic's JSON Log API; it remains JSON even when a protobuf protocol is also supplied. The log API accepts the same Blyp logger calls.

Log export preserves original timestamps and captures OpenTelemetry trace/span IDs when each record is created, before delivery queues run. Synthetic Blyp IDs remain `blyp.trace_id` attributes. Error class/message/stack and service resource attributes are searchable. Existing redaction runs before export; long attributes are bounded and marked with `blyp.truncated`.

An optional synchronous `logs.filter(record)` receives a redacted record, can return `null` to drop it, and has its returned record redacted again. Keep filters fast and avoid introducing new sensitive data.

An already initialized New Relic Node APM agent can supply logs-in-context metadata:

```ts
import newrelic from 'newrelic';

const connector = {
  enabled: true,
  licenseKey: process.env.NEW_RELIC_LICENSE_KEY,
  getLinkingMetadata: () => newrelic.getLinkingMetadata(),
};
```

Blyp allows only trace/span IDs, entity linking fields and hostname from this callback. It captures them before enqueueing. Initialize the APM agent using its documented startup/preload workflow. Choose one owner for log forwarding if that agent also forwards your application logs.

## Explicit environment configuration

```ts
import { newRelicConfigFromEnv } from '@blyp/core/config';

const newrelic = newRelicConfigFromEnv(process.env);
```

Set `NEW_RELIC_ENABLED=true` explicitly. The helper reads `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_ACCOUNT_ID`, `NEW_RELIC_REGION`, `NEW_RELIC_APP_NAME` (or `OTEL_SERVICE_NAME`), `NEW_RELIC_ENVIRONMENT`, `NEW_RELIC_SERVICE_VERSION`, `NEW_RELIC_SERVICE_NAMESPACE`, and `NEW_RELIC_LOGS_ENDPOINT`.

Signals use `NEW_RELIC_EVENTS_ENABLED`, `NEW_RELIC_TRACES_ENABLED`, `NEW_RELIC_METRICS_ENABLED`, `NEW_RELIC_REQUEST_TRACING`, and `NEW_RELIC_REQUEST_METRICS`, each set to `true` to opt in. Separate trace/metric endpoints use `NEW_RELIC_TRACES_ENDPOINT` and `NEW_RELIC_METRICS_ENDPOINT`.

Normal config resolution performs no environment reads or network checks. Account IDs accept positive safe integers or decimal strings and are normalized during resolution; invalid values throw.

## Server OpenTelemetry

Initialize telemetry once during Node/Bun application startup. Install peers for the signals you enable:

```sh
# API is required by the telemetry handle.
bun add @opentelemetry/api @opentelemetry/otlp-transformer@0.206.0

# Owned traces:
bun add @opentelemetry/resources@2 @opentelemetry/sdk-trace-node@2 \
  @opentelemetry/sdk-trace-base@2 @opentelemetry/context-async-hooks@2 \
  @opentelemetry/exporter-trace-otlp-proto@0.206

# Owned metrics:
bun add @opentelemetry/resources@2 @opentelemetry/sdk-metrics@2 \
  @opentelemetry/exporter-metrics-otlp-proto@0.206
```

```ts
import { initializeNewRelicTelemetry } from '@blyp/core/newrelic/telemetry';

const connector = {
  enabled: true,
  licenseKey: process.env.NEW_RELIC_LICENSE_KEY,
  accountId: process.env.NEW_RELIC_ACCOUNT_ID,
  serviceName: 'checkout-api',
  environment: 'production',
  events: { enabled: true },
  telemetry: {
    traces: true,
    metrics: true,
    requestTracing: true,
    requestMetrics: true,
    sampleRate: 0.1,
  },
};

const telemetry = initializeNewRelicTelemetry(connector);

await telemetry.withSpan('checkout', async () => {
  telemetry.counter('checkout.completed').add(1, { result: 'success' });
  telemetry.histogram('checkout.duration', { unit: 's' }).record(0.25);
  telemetry.gauge('checkout.queue.depth').record(4);
  telemetry.recordEvent('CheckoutCompleted', { orderId: 'ord-123', amount: 100 });
});

// Use the same serviceName in the framework logger configuration.
// createExpressLogger({ connectors: { newrelic: connector } })
```

`withSpan` preserves synchronous/asynchronous return values and the original thrown/rejected value. Handled exceptions can be recorded through the supplied span. Trace sampling is parent-based with a default 10% root ratio; use `sampleRate: 1` deliberately for development.

Owned providers refuse conflicting global registration. Existing OpenTelemetry applications can supply providers instead:

```ts
const telemetry = initializeNewRelicTelemetry({
  serviceName: 'checkout-api',
  telemetry: { providerMode: 'external', traces: true, metrics: true },
  tracerProvider: applicationTracerProvider,
  meterProvider: applicationMeterProvider,
});
```

External providers must already have the application's context propagation and exporters configured. Blyp does not register, flush or shut them down; the application owns those barriers. `getStatus().externalLifecycleManagedByApplication` identifies this mode. When request tracing is enabled, Blyp adds request-local bindings to the public context operations while delegating to the application’s context manager. It restores those operations on shutdown. Farm.js handler context is resolved through its public current-request API, including across asynchronous plugin hooks.

Owned exporters use HTTP/protobuf and gzip. Protobuf partial rejections fail the flush barrier and increment `getStatus().rejectedRecords.traces` or `.metrics`; HTTP acceptance alone does not establish successful ingestion. Collector diagnostic messages are excluded from returned errors. Metrics use delta temporality for counters and exponential histograms. Metrics reject non-finite values and counter decrements. Reusing an instrument name with different unit/description options throws.

Automatic request telemetry is separate from automatic request logging. Enable it at startup, use matching service names, and it continues to run when request logs are suppressed. It accepts valid W3C `traceparent`, reuses active server spans, and ends owned spans once. Fetch wrappers retain streamed bodies and finish on EOF/cancellation; Node middleware finishes on response completion/close.

An active remote parent starts a new local server span. Request-signal aborts finish telemetry with status 499, even while a handler remains pending. Explicit OpenTelemetry context bindings, including callbacks bound to `ROOT_CONTEXT`, retain their chosen context.

Default metric dimensions are method, matched route where available, and status. Frameworks without a matched-route interface use `_unmatched`, rather than raw paths. Default dimensions exclude user IDs, email, request IDs and query strings. Keep identifiers on logs/events and use bounded dimensions for metrics. Request counters are `blyp.http.server.requests`; durations are `blyp.http.server.duration` in seconds.

The adapters do not install general-purpose database/network instrumentation. Add official OpenTelemetry instrumentation in your application when needed. Native APM agents should retain ownership of their existing request spans.

## Events and direct metrics without a Node SDK

The neutral HTTP entrypoint works in Node, Bun, Workers, and Convex actions/HTTP actions. It has no Node/OpenTelemetry SDK imports:

```ts
import { createNewRelicHttpClient } from '@blyp/core/newrelic/http';

const nr = createNewRelicHttpClient({
  enabled: true,
  licenseKey: ingestLicenseKey,
  accountId: 123456,
  serviceName: 'checkout-api',
  events: { enabled: true },
});

nr.recordEvent('PaymentCompleted', { orderId: 'ord-123', success: true });
nr.recordMetric({ type: 'gauge', name: 'queue.depth', value: 4 });
nr.recordMetric({ type: 'count', name: 'payment.completed', value: 1, intervalMs: 1000 });
nr.recordMetric({
  type: 'summary', name: 'payment.duration', intervalMs: 1000,
  value: { count: 2, sum: 0.6, min: 0.2, max: 0.4 },
});

await nr.flush({ timeoutMs: 5000 });
await nr.shutdown();
```

Timestamps are Unix milliseconds. Counts and summaries require a positive integer `intervalMs`; summaries validate count/min/max/sum consistency. Event names use letters, digits, underscores and colons, up to 255 characters. Attributes must have primitive finite values; reserved protocol and entity fields are rejected. Redaction occurs before payload creation.

The direct HTTP client batches in memory, caps its queue, applies payload limits, and retries transient errors with jitter and bounded `Retry-After`. Authentication/validation errors are permanent. `getStatus()` reports pending, accepted and failed counts. In Node/Bun, the telemetry handle also exposes `recordMetric(point)` for direct Metric API points and accepts `delivery` settings to bind events and direct metrics to Blyp's shared durable delivery manager. Its optional `metricApiEndpoint` is independent of OTLP metric endpoints. Span/metric SDK batching is independent of that durable queue. Delivery is at least once; retries after partial success can duplicate records. Never treat telemetry counters/events as an accounting ledger.

Convex's log preset continues to use isolate-safe OTLP/HTTP JSON, including resource attributes, correlation, redaction and limits. Convex doesn't initialize Node SDK providers. Its existing action-only export rules and `otlp: false` remain in force. Direct HTTP telemetry is explicit and is not automatically controlled by that log setting.

## Browser monitoring

Install the optional official SDK:

```sh
bun add @newrelic/browser-agent
```

Call initialization after client mount, using the browser app configuration generated by New Relic:

```ts
import { initializeNewRelicBrowser, createNewRelicBrowserLogger } from '@blyp/core/newrelic/browser';

const bridge = await initializeNewRelicBrowser({
  info: { licenseKey: browserKey, applicationID: '123456', beacon: 'bam.nr-data.net', errorBeacon: 'bam.nr-data.net' },
  loader_config: { accountID: '123', trustKey: '123', agentID: '456', licenseKey: browserKey, applicationID: '123456' },
  init: { distributed_tracing: { enabled: true } },
});
const log = createNewRelicBrowserLogger({ bridge });
log.info('checkout loaded');
bridge.recordEvent('CheckoutOpened', { source: 'navigation' });
bridge.noticeError(new Error('Handled checkout error'));
bridge.setUserId('user-123');
bridge.setAttribute('subscriptionTier', 'pro');
bridge.breadcrumb('checkout opened');
```

Imports are SSR-safe; initialization during SSR throws an actionable error. Repeated initialization with the same app/key reuses the agent; changed credentials require a new page lifecycle. Session replay defaults to disabled and can be configured explicitly through `init.session_replay`.

For an existing copy/paste, APM-injected or npm agent, use `attachNewRelicBrowser(agent)` instead of initializing another agent. Unsupported agent methods throw with feature/update guidance. Blyp does not install competing global console/error/network patches.

To retain backend forwarding:

```ts
import { createClientLogger } from '@blyp/core/client';

const backend = createClientLogger({ connector: 'newrelic' });
const log = createNewRelicBrowserLogger({ bridge, delivery: 'backend', backend });
// Choose delivery: 'both' explicitly to send the same log through both paths.
```

Native logger delivery defaults to `agent`. Error reporting is an explicit bridge operation, separate from error-level log calls, to avoid duplicate SDK error capture.

## React Native and Expo

```sh
bun add newrelic-react-native-agent
```

```ts
import { Platform } from 'react-native';
import { initializeNewRelicMobile, createNewRelicMobileLogger } from '@blyp/core/newrelic/mobile';

const bridge = await initializeNewRelicMobile({
  platform: Platform.OS === 'ios' ? 'ios' : 'android',
  androidAppToken,
  iosAppToken,
  agentConfig: { distributedTracingEnabled: true },
});
const log = createNewRelicMobileLogger({ bridge });
log.info('app started');
await bridge.noticeError(new Error('Handled application error'));
bridge.breadcrumb('opened checkout');
bridge.setUserId('user-123');
```

Use `attachNewRelicMobile(agent)` for an existing native agent. Platform tokens are selected explicitly, and startup is idempotent. The native bridge has no Expo network dependency.

Native monitoring requires linking and rebuilding the app. For Expo, add the official `newrelic-react-native-agent` config plugin, run prebuild, and use a development/native build. Expo Go can keep using `createExpoLogger({ connector: 'newrelic', endpoint: backendUrl })` for backend forwarding. Explicit `delivery: 'backend' | 'both'` accepts that logger as the bridge's backend destination.

Configure source-map, Android mapping and iOS dSYM uploads in build environments. Keep the upload user API key out of app runtime configuration. Follow [React Native installation](https://docs.newrelic.com/docs/mobile-monitoring/new-relic-monitoring-react-native/monitor-your-react-native-application/) and [EAS build configuration](https://docs.newrelic.com/docs/mobile-monitoring/new-relic-monitoring-react-native/configure-eas-build-react-native/).

Browser/mobile SDKs own harvesting. Bridge `flush()` and `shutdown()` return `{ status: 'unsupported', reason: 'agent-managed' }`; accepting an SDK call does not confirm backend delivery.

## Read-only account API

This server-only entrypoint has no telemetry SDK dependency:

```ts
import { createNewRelicApiClient } from '@blyp/core/newrelic/api';

const api = createNewRelicApiClient({
  userApiKey: process.env.NEW_RELIC_USER_API_KEY!,
  accountId: 123456,
  region: 'eu',
  timeoutMs: 5000,
});
const accounts = await api.listAccounts();
await api.checkConnection();
const rows = await api.queryNrql("SELECT count(*) FROM Log SINCE 5 minutes ago");
const entity = await api.getEntity(entityGuid);
```

Account discovery never silently chooses an account. Scoped NRQL requires an explicit account ID, and a configured account cannot be overridden to another account. Entity responses are checked against configured account scope. GraphQL variables carry user input, and partial GraphQL errors are rejected.

`NewRelicApiError.kind` distinguishes authentication, permission, HTTP, timeout, network, GraphQL and account errors. Diagnostics do not include response bodies, keys or arbitrary fetch error text. Connection checks verify user-key permissions only; they do not validate ingest credentials. HTTP timeout and NRQL server `timeoutSeconds` are separate bounds.

Dashboard/alert/resource mutations and key provisioning are outside this API. Use NerdGraph or the New Relic UI for those operations. See [NerdGraph](https://docs.newrelic.com/docs/apis/nerdgraph/get-started/introduction-new-relic-nerdgraph/).

## Flush, shutdown and serverless

```ts
const result = await telemetry.flush({ timeoutMs: 5000 });
if (result.status !== 'delivered') {
  console.warn('Telemetry barrier:', result.status);
}
await telemetry.shutdown({ timeoutMs: 5000 });
```

Await explicit barriers before a serverless action finishes. Flush timeouts bound the caller's wait; pending work may settle later. `delivered` means the configured transport completed its barrier and New Relic accepted the HTTP export, not that New Relic has processed/indexed every record. Check `NrIntegrationError` for destination-side validation failures.

Blyp's New Relic/OTLP lifecycle does not call `process.exit` or install signal handlers. Register application-owned signal hooks if needed. Shutdown is idempotent, closes owned queues/providers, and preserves externally supplied providers. Failed/dropped exports remain visible in status/flush results. Existing base logger flush results identify logs through the `otlp` destination.

## Useful NRQL

```sql
SELECT count(*) FROM Log WHERE service.name = 'checkout-api' FACET blyp.level SINCE 1 hour ago
SELECT * FROM Log WHERE trace.id = 'TRACE_ID' SINCE 1 hour ago
SELECT count(*) FROM Span WHERE service.name = 'checkout-api' FACET http.route SINCE 1 hour ago
SELECT percentile(blyp.http.server.duration, 50, 95, 99) FROM Metric FACET http.route SINCE 1 hour ago
SELECT sum(blyp.http.server.requests) FROM Metric FACET http.response.status_code SINCE 1 hour ago
SELECT count(*) FROM CheckoutCompleted FACET success SINCE 1 day ago
SELECT * FROM NrIntegrationError SINCE 30 minutes ago
```

Prefer low-cardinality facets for operational dashboards. Keep business events distinct from request metrics to avoid counting a multi-stage business flow as multiple API invocations. This separation follows the useful patterns in CarsXE's custom-event and latency-metric integration.

## Verification and limits

Automated tests cover wire formats and gzip, configuration, correlation, truncation, retry/permanent failures, queue drops, SDK ownership, concurrent contexts, streaming/abort handling, client routing, and account API scoping. Package checks cover ESM/CJS exports and neutral/browser/native dependency boundaries.

Live New Relic account ingestion and native-device builds require your test account/build environment. SDK bridges are exercised using injected agents; they do not replace native crash/network monitoring or a production end-to-end ingestion check.
