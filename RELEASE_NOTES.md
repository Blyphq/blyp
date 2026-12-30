# 0.1.44 — Reliable request logging and asynchronous file rotation

- Batch file writes asynchronously and stream gzip compression outside the shared file lock. Keep the newest archives when workers finish compressing out of order.
- Log the final Elysia response status, including returned sign-in refusals. Share a request ID with an existing application logger using `getActiveRequestTraceId()`.
- Show redacted `customProps` on automatic HTTP console lines even when file logging is disabled. Protect HTTP fields and keep the basic record when a callback throws.
- Skip repeated lookups for a missing optional OpenTelemetry API. Use `requestDetails: 'minimal'` or `requestSampleRate` to reduce work on high-volume routes.
- Wait for console writes and deferred Elysia access logs during shutdown. Use `forwardWorkerLogs` in a parent process to combine individual worker pipes.

**Upgrade notes**

- Review `customProps` before upgrading. To limit console output to the request ID, set `consoleCustomProps: ['requestId']`. Use `[]` to hide all custom fields on automatic console lines.
- File writes are now queued. Await `logger.flush()` before reading logs and `logger.shutdown()` before exiting. Check the result for failures or timeouts. A full queue drops new file writes and reports a failed flush.
- Upgrade all writers sharing a log directory together, or use separate directories during rollout. See the [file logging guide](https://github.com/Blyphq/blyp/blob/v0.1.44/docs/README.md#file-logging).

# 0.1.43 — Package provenance and logging guides

- Publish Core from GitHub Actions with npm provenance. Install the current release with `npm install @blyp/core@latest`.
- Include the MIT license and [JavaScript and TypeScript quick starts](https://www.blyp.dev/docs/guides/javascript-typescript-logging-libraries).
- Follow an order in the [HyperJS tracing tutorial](https://www.blyp.dev/docs/guides/hyperjs-logging). The runtime API is unchanged from 0.1.42.

# 0.1.42 — HyperJS integration

- Register `createLogger()` from `@blyp/core/hyperjs` on a root Hyper app to log requests and errors, use request-scoped structured logs, and ingest browser events on unmatched POSTs.
- Try the [interactive demo](https://github.com/Blyphq/blyp/tree/v0.1.42/examples/hyperjs) or follow the [HyperJS guide](https://www.blyp.dev/docs/integrations/hyperjs).
- Keep request context across separately bundled entrypoints and apply custom redaction keys to framework logs.
- Fix HTTP, Better Stack and Databuddy connector loading in published builds. HTTP flushes now wait for pending sends.

# 0.1.41 — Blyp Cloud batch retries

- Retry a Cloud batch once after a network failure or HTTP 502, 503 or 504 without a Retry-After header. Both attempts share the original 4.5 second timeout.
- Reuse the same payload and idempotency key so Cloud can recognize a batch whose acknowledgement was lost. Runtimes without Web Crypto UUID support continue to send once.
- If you host your own ingestion endpoint, enable idempotency-key handling before upgrading to prevent duplicate events.

# 0.1.40 — Blyp Cloud

- Send logs to Blyp Cloud with the cloud destination or the `@blyp/core/cloud` connector.
- Configure the project key separately from the server-side API key. Use `@blyp/cli@0.1.60` to initialize the configuration and send a test event.
- Include source locations and repository metadata where available, with Cloudflare Workers support.
- Retry transient SQLite journal-mode locks when multiple writers open a shared spool.
- Update runtime validation to Zod 4.6.7.
- Allow the optional Drizzle 0.45 peer used by Better Auth so npm can resolve a clean installation.

# 0.1.36 — Cloudflare Agents events

- Add `@blyp/core/ai/cloudflare` with `blypObservability()` for native Cloudflare Agents lifecycle, RPC, tool, scheduling, workflow, MCP, recovery, and error events.
- Emit Workers-compatible structured console records with safe technical metadata by default, opt-in sanitized payloads, exclusions, redaction, and byte limits. Accept compatible custom structured loggers.
- Preserve native Cloudflare diagnostics forwarding by default and isolate observer failures from agent execution. Requires optional Agents `~0.30.0`; model transcripts, token usage, aggregated turn summaries, and direct Workers AI calls remain outside this adapter.
- Harden shared log normalization and redaction so literal `__proto__` data keys cannot change object prototypes or bypass custom redaction.

# 0.1.35 — S3 storage

- Add an S3 primary destination with compressed immutable batches, bounded memory delivery, and an optional SQLite recovery spool.
- Add matching Studio source links, explicit time-range loading, shared versioned datasets, caching, and read grants.
- See [configuration and validation status](docs/connectors/s3.md).

# 0.1.34 — Eve agent tracing

- Added `@blyp/core/ai/eve` with `blypHook()` for one aggregated AI trace per Eve turn, including tools, asynchronous tasks, model usage, event timing, outcomes, and session lineage.
- Preserves bounded, sanitized turn state across Eve workflow execution boundaries. Captured content remains disabled by default; raw provider payloads are unavailable.
- Requires optional Eve `~0.80.1` and Node.js 24+. Eve requires AI SDK 7; Blyp's separate Vercel middleware remains on SDK 6. Existing entrypoints do not load Eve.
- Delivery remains best effort; emission and Eve's state checkpoint do not provide exactly-once guarantees.

# 0.1.33 — expanded New Relic integration

- Added US/EU/JP capability configuration, service attributes, explicit environment mapping, Log API/protobuf export, native trace correlation, and bounded delivery with observable failures.
- Added optional OpenTelemetry traces/metrics, request instrumentation, custom events/direct metrics, browser/React Native SDK bridges, and read-only NerdGraph account APIs through separate entrypoints.
- Preserved existing logging configuration and backend browser/Expo forwarding. New capabilities require explicit opt-in; account IDs supplement the correct credential type.
- Removed OTLP-owned process signal/exit handling; applications own shutdown hooks. See [New Relic setup and migration](docs/connectors/newrelic.md).
- Hardened browser and Convex redaction, Log API envelopes, request-context isolation and abort handling, metric summary validation, and queued flush/shutdown results. Standalone structured loggers now release their owned queues automatically and expose explicit delivery barriers.
- Verified 510 tests, TypeScript, production/Convex builds, and packed CJS/ESM imports, delivery and worker cleanup.

# 0.1.32 — connector reliability

- Fix automatic PostHog/Sentry connector loading from packed CommonJS and ESM installations. Sender factories are exported through the existing public connector entrypoints; install-time bundle patches are no longer required.
- Automatically capture native and supported serialized error-bearing records at every severity. Ordinary messages remain logs. PostHog honors the error-tracking enable/mode switches.
- Restore transported exception stacks and nested causes; avoid connector-generated stacks for serialized errors without a stack.
- Complete PostHog flush across OTLP logs, SDK exception enrichment and delivery. Fix the dedicated PostHog logger's no-op flush/shutdown. Add optional timeout/result contracts to standalone and destination loggers, and report observed Sentry exception transport failures.
- Add Sentry scope mappings for tags, extras, fingerprints, contexts and verified user IDs while preserving application initialization and per-event scope isolation.
- Strip SDK-added source lines from Blyp PostHog/Sentry exceptions by default. Add PostHog SDK `beforeSend` pass-through and Sentry final envelope filtering without replacing existing application hooks.
- Add weak, expiring object-identity ownership claims for application/framework deduplication, with explicit failure release and pending-suppression tradeoffs.
- Document identity/correlation mappings and accept Next.js 16 peers. Framework correlation reuses a valid active OTel trace instead of generating a conflicting ID.
- Make default server logger initialization lazy. Explicit no-persistence configurations skip config/.gitignore bootstrap writes and leave no SQLite queue or log files.
- Add reproducible published-package investigation and real-SDK packed-artifact CJS/ESM collector tests.

Compatibility changes: warning/info records containing supported errors now create handled exceptions in automatic mode; default source-line enrichment is removed (opt in with `includeSourceContext`); unverified browser `metadata.posthogDistinctId` is no longer used as person identity; standalone/destination flush returns completion information instead of only `void`; transported errors without a stack no longer acquire a synthetic one. Importing a server entrypoint alone no longer initializes its default logger. Existing explicit `loadConfig()` and default-logger use retain historical project bootstrap behavior. Observed delivery failures latch for the connector lifetime; recreate the logger after addressing a failed destination.

Version `0.1.32` contains these connector fixes and supersedes the local `0.1.32-carsxe.1` validation build. See [connector contracts](docs/connectors/contracts.md), [investigation](docs/connectors/investigation.md) and [CarsXE migration](docs/connectors/carsxe-migration.md).
