import { join } from 'node:path';
import { ok, type Hyper } from '@hyper/core';
import { scenarios } from './scenarios.ts';

// Both src/server.ts and the build in dist/ live one directory below the project root.
const asset = (name: string) => new Response(Bun.file(new URL('../src/ui/' + name, import.meta.url)));

// Only expose demo fields. Raw headers, cookies, stack traces and session details stay off the page.
async function recordsFor(logDir: string, traceId: string) {
  const file = Bun.file(join(logDir, 'log.ndjson'));
  if (!(await file.exists())) return [];
  const records = [];
  for (const line of (await file.text()).split('\n')) {
    if (!line.includes(traceId)) continue;
    // A concurrent write can leave a partial final line in this snapshot.
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.traceId !== traceId) continue;
    const data = row.data ?? {};
    const fields = {
      type: data.type, method: data.method ?? row.method, path: data.url ?? row.path,
      route: data.route ?? row.route, status: data.statusCode ?? row.status,
      durationMs: data.responseTime ?? row.duration, groupId: row.groupId,
      orderId: row.bindings?.orderId, items: row.items ?? data.items ?? data.data?.items,
      totalCents: row.totalCents, events: row.events, customer: row.auth?.actor?.id,
      pickupCode: data.pickupCode ?? data.data?.pickupCode, password: data.password, locker: data.locker,
      storefront: data.serverContext?.storefront, error: data.error, code: data.code, fix: data.fix,
    };
    records.push({
      level: row.level, message: row.message, timestamp: row.timestamp,
      fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== '[undefined]')),
    });
  }
  return records;
}

export function addInspector(app: Hyper, logDir: string) {
  app.get('/', () => asset('index.html'))
    .get('/demo/styles.css', () => asset('styles.css'))
    .get('/demo/inspector.js', () => asset('inspector.js'))
    .get('/demo/scenarios', () => ok(scenarios()))
    .get('/demo/traces/:id', async ({ params }) => ok(await recordsFor(logDir, params.id), {
      headers: { 'cache-control': 'no-store' },
    }));
}
