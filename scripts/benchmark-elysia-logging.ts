// bun scripts/benchmark-elysia-logging.ts
// Timed from a shared start signal through file shutdown. HTTP runs in process,
// stdout goes to /dev/null, verification and process startup are outside timing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { Elysia } from 'elysia';
import pino from 'pino';
import { createElysiaLogger } from '../src/frameworks/elysia';

const workers = 5;
const requests = 3000;
const rounds = 5;
const batch = 50;
type Settings = {
  minimal?: boolean; isolated?: boolean; persistent?: boolean; worker?: boolean;
  sample?: number; noRotation?: boolean; pino?: boolean;
};
const profiles: Record<string, Settings> = {
  full: {},
  persistent: { persistent: true },
  isolated: { isolated: true },
  'isolated-handles': { isolated: true, persistent: true },
  thread: { worker: true },
  'isolated-thread': { worker: true, isolated: true, persistent: true },
  minimal: { minimal: true },
  'minimal-isolated': { minimal: true, isolated: true },
  'minimal-handles': { minimal: true, isolated: true, persistent: true },
  'sample-10%': { sample: 0.1 },
  'minimal-plain': { minimal: true, isolated: true, persistent: true, noRotation: true },
  'pino-plain': { pino: true, isolated: true, noRotation: true },
};

function createApp(dir: string, id: string, settings: Settings) {
  if (settings.pino) {
    // Reference only. Pino has no Blyp redaction, tracing or rotation here.
    const folder = path.join(dir, 'worker-' + id);
    fs.mkdirSync(folder);
    const stream = pino.destination({ dest: path.join(folder, 'log.ndjson'), sync: false, minLength: 4096 });
    const log = pino({}, pino.multistream([{ stream }, { stream: process.stdout }]));
    const app = new Elysia().derive(() => ({ start: performance.now() }))
      .onAfterResponse(({ request, path, set, start }) => {
        log.info({ data: {
          method: request.method, url: path, statusCode: set.status,
          responseTime: Math.round(performance.now() - start),
          requestId: request.headers.get('x-request-id'),
        } }, 'request');
      });
    return { app, close: async () => { const closed = once(stream, 'close'); stream.end(); await closed; } };
  }
  const app = createElysiaLogger({
    pretty: false,
    requestDetails: settings.minimal ? 'minimal' : 'full',
    requestSampleRate: settings.sample,
    customProps: ({ request }) => ({ requestId: request.headers.get('x-request-id') }),
    logDir: dir,
    file: {
      worker: settings.worker ?? false,
      workerId: settings.isolated ? id : '',
      persistent: settings.persistent ?? false,
      rotation: { enabled: !settings.noRotation, maxSizeBytes: 256 * 1024, maxArchives: 200 },
    },
  });
  return { app, close: async () => {
    const report = await app.decorator.log.shutdown({ timeoutMs: 15000 });
    assert.equal(report.status, 'delivered', JSON.stringify(report));
  } };
}

type Stats = { end: number; sent: number; rss: number; batches: number[] };
async function runWorker(dir: string, id: string, settings: Settings) {
  const { app, close } = createApp(dir, id, settings);
  app.get('/hello', () => 'ok');
  app.get('/error', ({ set }: { set: { status: number } }) => { set.status = 500; return 'error'; });
  fs.writeFileSync(path.join(dir, 'ready-' + id), '');
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(path.join(dir, 'start'))) {
    assert(Date.now() < deadline, 'Worker start timed out');
    await Bun.sleep(1);
  }
  const batches: number[] = [];
  let rss = process.memoryUsage().rss;
  for (let start = 0; start < requests; start += batch) {
    const t = performance.now();
    for (let i = start; i < start + batch; i++) {
      const error = i % 100 === 0;
      const response = await app.handle(new Request('http://localhost/' + (error ? 'error' : 'hello'), {
        headers: { 'x-request-id': id + '-' + i, 'user-agent': 'Example/1.0' },
      }));
      assert.equal(response.status, error ? 500 : 200);
    }
    // Include Elysia's deferred after-response hooks in each batch.
    await new Promise<void>(resolve => setImmediate(resolve));
    batches.push(performance.now() - t);
    rss = Math.max(rss, process.memoryUsage().rss);
  }
  const sent = Date.now();
  await close();
  const stats: Stats = { end: Date.now(), sent, rss, batches };
  fs.writeFileSync(path.join(dir, 'done-' + id), JSON.stringify(stats));
}

function verify(dir: string, settings: Settings) {
  const seen = new Set<string>();
  const errors = new Set<string>();
  for (let worker = 0; worker < (settings.isolated ? workers : 1); worker++) {
    const folder = settings.isolated ? path.join(dir, 'worker-' + worker) : dir;
    const archive = path.join(folder, 'archive');
    const check = (file: string) => {
      const target = path.basename(file).startsWith('log.error.') ? errors : seen;
      const text = file.endsWith('.gz') ? gunzipSync(fs.readFileSync(file)).toString() : fs.readFileSync(file, 'utf8');
      assert(text.endsWith('\n'), 'Truncated file ' + file + ', bytes ' + text.length);
      for (const line of text.trimEnd().split('\n')) {
        const { requestId, statusCode } = JSON.parse(line).data;
        const [id, index] = requestId.split('-').map(Number);
        assert(id >= 0 && id < workers && index >= 0 && index < requests && requestId === id + '-' + index);
        if (settings.isolated) assert.equal(id, worker);
        assert.equal(statusCode, index % 100 === 0 ? 500 : 200);
        if (target === errors) assert.equal(statusCode, 500);
        assert(!target.has(requestId), 'Duplicate ID ' + requestId);
        target.add(requestId);
      }
    };
    check(path.join(folder, 'log.ndjson'));
    if (!settings.pino) check(path.join(folder, 'log.error.ndjson'));
    if (fs.existsSync(archive)) for (const name of fs.readdirSync(archive)) {
      assert(name.endsWith('.ndjson.gz'), 'Unfinished rotation ' + name);
      check(path.join(archive, name));
    }
  }
  for (let id = 0; id < workers; id++) {
    for (let i = 0; i < requests; i += 100) {
      const key = id + '-' + i;
      assert(seen.has(key) && (settings.pino || errors.has(key)), 'Missing error ' + key);
    }
  }
  if (settings.sample !== undefined) {
    const fraction = (seen.size - errors.size) / (workers * requests - errors.size);
    assert(Math.abs(fraction - settings.sample) < 0.03, 'Unexpected sample count ' + seen.size);
  } else assert.equal(seen.size, workers * requests, 'Missing request IDs');
  return seen.size;
}

async function measure(profile: string, script = import.meta.path) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blyp-bench-'));
  const children = Array.from({ length: workers }, (_, id) =>
    Bun.spawn([process.execPath, script, '--child', dir, String(id), profile], {
      cwd: path.resolve(path.dirname(script), '..'),
      stdout: 'ignore', stderr: 'inherit',
    })
  );
  try {
    const deadline = Date.now() + 20000;
    while (!children.every((_, id) => fs.existsSync(path.join(dir, 'ready-' + id)))) {
      assert(!children.some(child => child.exitCode !== null), 'Worker initialization failed');
      assert(Date.now() < deadline, 'Worker initialization timed out');
      await Bun.sleep(2);
    }
    const start = Date.now();
    fs.writeFileSync(path.join(dir, 'start'), '');
    const exits = await Promise.all(children.map(child => child.exited));
    assert(exits.every(code => code === 0), 'Worker failed');
    const stats: Stats[] = children.map((_, id) =>
      JSON.parse(fs.readFileSync(path.join(dir, 'done-' + id), 'utf8')));
    const batches = stats.flatMap(s => s.batches).sort((a, b) => a - b);
    return {
      totalMs: Math.max(...stats.map(s => s.end)) - start,
      requestsMs: Math.max(...stats.map(s => s.sent)) - start,
      p99BatchMs: Number(batches[Math.ceil(0.99 * batches.length) - 1]!.toFixed(2)),
      peakMiB: Math.round(Math.max(...stats.map(s => s.rss)) / 1024 / 1024),
      retained: verify(dir, profiles[profile]!),
    };
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(child => child.exited));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--child') {
  await runWorker(process.argv[3]!, process.argv[4]!, profiles[process.argv[5]!]!);
} else {
  const names = process.argv.slice(2);
  if (!names.length) names.push(...Object.keys(profiles));
  const base = process.env.BLYP_BENCH_CONTROL;
  const results: Record<string, Awaited<ReturnType<typeof measure>>[]> = {};
  for (let i = 0; i < rounds; i++) {
    for (const name of i % 2 ? [...names].reverse() : names) {
      assert(Object.hasOwn(profiles, name), 'Unknown profile ' + name);
      // Pair controls next to the corresponding candidate, alternating order
      // so sustained CPU load does not penalize only one implementation.
      const pair: [string, string][] = [[name, import.meta.path]];
      if (base && (name === 'full' || name === 'minimal')) pair.push(['base-' + name, base]);
      for (const [label, script] of i % 2 ? pair.reverse() : pair) {
        (results[label] ??= []).push(await measure(name, script));
      }
    }
  }
  const summary = Object.entries(results).map(([name, runs]) => {
    const median = (key: keyof typeof runs[number]) =>
      runs.map(r => r[key]).sort((a, b) => a - b)[Math.floor(rounds / 2)]!;
    return { name, totalMs: median('totalMs'), requestsMs: median('requestsMs'),
      p99BatchMs: median('p99BatchMs'), peakMiB: median('peakMiB'), retained: median('retained') };
  });
  console.table(summary);
  if (process.env.BLYP_BENCH_OUTPUT) {
    fs.writeFileSync(process.env.BLYP_BENCH_OUTPUT, JSON.stringify({ workers, requests, batch, rounds, results, summary }, null, 2));
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      '### Five Bun processes, 15,000 Elysia requests',
      '| Mode | Total ms | Requests ms | p99 per 50 requests (ms) | Peak MiB per process | Retained |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...summary.map(row => '| ' + Object.values(row).join(' | ') + ' |'),
      '',
    ].join('\n'));
  }
  if (base) {
    for (const name of names.filter(name => name === 'full' || name === 'minimal')) {
      const before = summary.find(row => row.name === 'base-' + name);
      const after = summary.find(row => row.name === name);
      assert(before && after, 'Missing comparison for ' + name);
      for (const metric of ['totalMs', 'requestsMs'] as const) {
        const change = Math.round(100 * (after[metric] / before[metric] - 1));
        const message = name + ' ' + metric + ' changed ' + change + '% vs base';
        // Wall times on shared runners vary. Surface a warning without blocking a release.
        console.log((change > 25 ? '::warning::' : '') + message);
      }
    }
  }
}
