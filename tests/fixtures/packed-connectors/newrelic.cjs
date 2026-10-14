const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

module.exports = async function verifyNewRelic(load) {
  const received = [];
  const server = http.createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    let bytes = Buffer.concat(chunks);
    if (request.headers['content-encoding'] === 'gzip') bytes = gunzipSync(bytes);
    const body = request.headers['content-type'] === 'application/x-protobuf' ? bytes : JSON.parse(bytes.toString());
    received.push({ path: request.url, key: request.headers['api-key'], body });
    if (request.headers['content-type'] === 'application/x-protobuf') { response.setHeader('content-type', 'application/x-protobuf'); response.end(); return; }
    if (request.url === '/denied') { response.statusCode = 401; response.end(); return; }
    response.setHeader('content-type', 'application/json');
    response.end(request.url === '/api' ? JSON.stringify({ data: { actor: { accounts: [{ id: 123, name: 'test' }] } } }) : '{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  let telemetry, logger;
  try {
    const nr = await load('newrelic');
    const { initializeNewRelicTelemetry } = await load('newrelic/telemetry');
    const { createNewRelicHttpClient } = await load('newrelic/http');
    const { createNewRelicApiClient } = await load('newrelic/api');
    const browser = await load('newrelic/browser'); const mobile = await load('newrelic/mobile');
    const ingest = { enabled: true, licenseKey: 'fixture-ingest', accountId: 123, serviceName: 'fixture-newrelic', events: { enabled: true, endpoint: `${endpoint}/events` } };
    telemetry = initializeNewRelicTelemetry({ ...ingest, metricApiEndpoint: `${endpoint}/direct-metrics`, telemetry: { traces: true, metrics: true, sampleRate: 1, tracesEndpoint: `${endpoint}/traces`, metricsEndpoint: `${endpoint}/metrics` } });
    logger = nr.createNewRelicLogger({ connectors: { newrelic: { ...ingest, logs: { endpoint: `${endpoint}/logs`, protocol: 'http/protobuf' } } } });
    telemetry.recordMetric({ type: 'count', name: 'fixture.handle.direct', value: 1, intervalMs: 1000 });
    telemetry.withSpan('fixture', () => { logger.info('packed correlation'); telemetry.counter('fixture.requests').add(1); });
    assert.equal((await logger.flush()).status, 'delivered'); assert.equal((await telemetry.flush()).status, 'delivered');
    const client = createNewRelicHttpClient(ingest, { metricsEndpoint: `${endpoint}/direct-metrics` });
    client.recordEvent('FixtureCheckout', { success: true }); client.recordMetric({ type: 'count', name: 'fixture.direct', value: 1, intervalMs: 1000 });
    assert.equal((await client.flush()).status, 'delivered'); await client.shutdown();
    assert.equal((await createNewRelicApiClient({ userApiKey: 'fixture-user', accountId: 123, endpoint: `${endpoint}/api` }).checkConnection()).connected, true);
    let browserCalls = 0; browser.createNewRelicBrowserLogger({ agent: { log() { browserCalls++; } } }).info('browser'); assert.equal(browserCalls, 1);
    let mobileCalls = 0; mobile.createNewRelicMobileLogger({ agent: { logAttributes() { mobileCalls++; } } }).info('mobile'); assert.equal(mobileCalls, 1);
    assert.equal(browser.attachNewRelicBrowser({}).flush().status, 'unsupported');
    assert.equal(mobile.attachNewRelicMobile({}).shutdown().status, 'unsupported');
    for (const path of ['/logs', '/traces', '/metrics', '/events', '/direct-metrics']) {
      const record = received.find(record => record.path === path); assert.ok(record, `Missing ${path}`); assert.equal(record.key, 'fixture-ingest');
    }
    assert.equal(received.find(record => record.path === '/api').key, 'fixture-user');
    assert.equal(nr.newRelicConfigFromEnv({ NEW_RELIC_ENABLED: 'true' }).enabled, true);
    const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blyp-nr-rejected-'));
    const { createStandaloneLogger } = await load('standalone');
    const automatic = createStandaloneLogger({ level: 'silent', pretty: false, file: { enabled: false }, clientLogging: false, connectors: {
      newrelic: { ...ingest, logs: { endpoint: `${endpoint}/denied` } },
      delivery: { enabled: true, durableQueuePath: path.join(queueDir, 'automatic.sqlite'), pollIntervalMs: 1, retry: { maxAttempts: 1 } },
    } });
    const denied = nr.createNewRelicLogger({ connectors: {
      newrelic: { ...ingest, logs: { endpoint: `${endpoint}/denied` } },
      delivery: { enabled: true, durableQueuePath: path.join(queueDir, 'queue.sqlite'), pollIntervalMs: 1, retry: { maxAttempts: 1 } },
    } });
    try {
      automatic.info('automatic rejection');
      assert.equal((await automatic.flush()).status, 'failed');
      const closing = automatic.shutdown();
      assert.equal(automatic.child({ child: true }).shutdown(), closing);
      assert.equal((await closing).status, 'failed');
      const standaloneStructured = [0, 1, 2].map(index => nr.createStructuredNewRelicLogger('packed-structured', { index }, { connectors: {
        newrelic: { ...ingest, logs: { endpoint: index === 2 ? `${endpoint}/denied` : `${endpoint}/structured` } },
        delivery: { enabled: true, durableQueuePath: path.join(queueDir, `structured-${index}.sqlite`), pollIntervalMs: 1, retry: { maxAttempts: 1 } },
      } }).set({ lifecycle: 'one-record' }));
      standaloneStructured.forEach(log => log.emit());
      assert.deepEqual((await Promise.all(standaloneStructured.map(log => log.flush()))).map(result => result.status), ['delivered', 'delivered', 'failed']);
      denied.info('permanently rejected');
      assert.equal((await denied.shutdown()).status, 'failed');
      assert.equal((await denied.shutdown()).status, 'failed');
      // This process must exit naturally after the function returns: a referenced
      // SQLite worker surviving shutdown makes the parent package check time out.
    } finally { fs.rmSync(queueDir, { recursive: true, force: true }); }

  } finally {
    await logger?.shutdown(); await telemetry?.shutdown();
    await new Promise(resolve => server.close(resolve));
  }
};
