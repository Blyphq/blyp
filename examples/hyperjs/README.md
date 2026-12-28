# Blyp × HyperJS trace explorer

Run a local store API, send sample requests, and compare each HTTP response with the Blyp records that share its trace ID. The demo uses the SDK built in this checkout.

## Start the demo

Use Bun 1.5 or later. From the SDK root, run the following commands.

```sh
bun install --frozen-lockfile
bun run build
cd examples/hyperjs
bun install --frozen-lockfile
bun run dev
```

Open [the trace explorer](http://127.0.0.1:3141). Select a scenario or choose **Run all 14**. The page checks the response status, trace header and number of matching records. An expected error such as a 409 counts as a pass. Select a log entry to collapse its fields or click the trace ID to copy it.

The first install restores the Hyper 1.6.0 source files through the Hyper CLI and checks their hashes against `hyper.lock.json`. It needs access to the Hyper registry. The demo links `@blyp/core` to the SDK root. Rebuild the SDK after changing its source. Set `PORT` to change the default port.

![Trace explorer showing the order lookup response and two matching records](preview.png)

## What to try

- **Order lookup** shows the same trace ID in the response body, the response header and both log records. Compare it with **Signed-in customer** to see a simulated Better Auth session.
- **Structured checkout** groups two events in one record. **Invalid checkout** exercises validation before the handler runs.
- **Secret redaction** demonstrates built-in password masking and a custom rule for pickup codes. **Ignored health check** returns a trace header without writing a record.
- **Order conflict**, **Access denied**, **Unexpected error**, **Missing route** and **Wrong method** exercise typed errors, returned errors, exceptions and routing failures.
- **Browser event**, **Rejected event** and **Malformed event** send sample browser payloads to `POST /inngest`. The demo requires an `x-demo-client: cart` header for valid submissions.

The demo listens on loopback and uses sample data. Keep it local. The demo headers simulate identity and validation. They provide no authentication. The inspector reads selected fields from the current `logs/log.ndjson` file. Full records and the separate error file stay on disk. The inspector itself is excluded from request logging.

## Run the tests

From this directory, run the following commands.

```sh
bun run typecheck
bun run build
bun run test
```

The suite checks the scenarios through both `app.fetch()` and Bun's native HTTP router. It also exercises 32 overlapping requests, raw bodies, redirects, HEAD and OPTIONS, malformed JSON, path filters, plugins, streams, custom ingestion paths, explicit route precedence and delivery failures.

Tests use temporary directories and ephemeral loopback ports. Database tests use a Prisma test double. A local HTTP receiver deliberately returns 503 in one test to check that delivery failure preserves the application response. The corresponding Blyp warning is expected. No external account or service credentials are needed.

See [the Hyper app](src/app.ts), [scenario definitions](src/scenarios.ts) and [integration tests](test/app.test.ts).
