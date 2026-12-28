# Blyp Logger Test Suite

The test suite is split by concern instead of using one mixed catch-all file.

## 🧪 Test Layout

- `runtime.test.ts` - Runtime detection checks
- `colors.test.ts` - Color helper coverage
- `path-matching.test.ts` - `ignorePaths` and `includePaths` matcher coverage
- `config.test.ts` - config precedence and bootstrapping
- `error.test.ts` - application error registry and metadata coverage
- `parse-error.test.ts` - client-side error hydration and response parsing coverage
- `standalone.test.ts` - standalone logger API coverage
- `client-logger.test.ts` - browser/client logger coverage
- `file-logging.test.ts` - NDJSON persistence, rotation, and log reader coverage
- `frameworks/elysia.test.ts` - Elysia integration coverage
- `frameworks/hono.test.ts` - Hono integration coverage
- `frameworks/hyperjs.test.ts` - HyperJS request lifecycle and client ingestion using the CLI’s offline core snapshot
- `frameworks/express.test.ts` - Express integration coverage
- `frameworks/fastify.test.ts` - Fastify integration coverage
- `frameworks/nextjs.test.ts` - Next.js App Router integration coverage
- `frameworks/farmjs.test.ts` - Farm.js request, lifecycle, telemetry, and client-hook coverage
- `frameworks/react-router.test.ts` - React Router integration coverage
- `frameworks/tanstack-start.test.ts` - TanStack Start integration coverage
- `frameworks/sveltekit.test.ts` - SvelteKit integration coverage
- `frameworks/astro.test.ts` - Astro integration coverage
- `frameworks/nitro.test.ts` - Nitro integration coverage
- `frameworks/nuxt.test.ts` - Nuxt integration coverage
- `frameworks/workers.test.ts` - Cloudflare Workers integration coverage
- `ai-cloudflare.test.ts` - Cloudflare Agents native events, capture privacy, limits, and forwarding
- `frameworks/convex.test.ts` - Convex isolate logger, shared blyp.config, vendor sinks, bind/wrap, and action-only HTTP coverage
- `helpers/` - shared fixtures and temp-dir utilities
- `run-tests.ts` - lightweight test runner helper

## 🚀 Running Tests

### Using npm scripts:
```bash
# Run all tests
bun run test

# Run tests in watch mode
bun run test:watch

# Run all test files
bun run test:all

# Verify the packed Cloudflare adapter, declarations, deployment dry run, and real local Agent (Node.js 24+)
bun run test:packed-cloudflare
```

### Using Bun directly:
```bash
# Run one framework suite
bun test tests/frameworks/fastify.test.ts

# Run all tests
bun test tests/
```

## 📊 Test Coverage

The test suite covers:

### ✅ Runtime Detection
- Bun vs Node.js detection
- File system operations
- Path operations
- Environment variable access

### ✅ Standalone Logger
- All log levels (info, success, critical, debug, error, warning)
- Table data logging with visual output
- Caller location tracking
- Performance testing (100 logs in ~3ms)

### ✅ Server Frameworks
- Elysia
- Hono
- HyperJS
- Express
- Fastify
- Next.js App Router
- Farm.js
- React Router
- TanStack Start
- SvelteKit
- Astro
- Nitro
- Nuxt

### ✅ Core Coverage
- Runtime detection
- Color helpers
- Standalone logger behavior
- Client logger sync behavior
- NDJSON persistence and rotation
- Config bootstrapping
- `ignorePaths` and `includePaths` matching
# Eve connector validation

`bun test tests/ai-eve.test.ts` exercises aggregation and JSON state restoration against Eve's pinned context container. `bun run test:packed-eve` requires Node.js 24+, builds and packs Blyp, installs an isolated Eve 0.80.1 / AI SDK 7 fixture, checks ESM/CommonJS and declarations, and runs a real deterministic Eve runtime eval across model/tool steps and consecutive turns, plus JSON recovery in a fresh process. It also verifies unrelated entrypoints without Eve installed. The fixture makes no provider requests and uses no model credentials.
