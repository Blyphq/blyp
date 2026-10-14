import type { NewRelicAttributes, NewRelicConnectorConfig } from '../../types/core/config';
import type { LogRecord } from '../../types/core/file-logger';
import { boundedFlush, type FlushOptions } from '../flush';
import { CONNECTOR_BATCH_DISPATCH, CONNECTOR_DELIVERY_BINDER, type ConnectorDeliveryBinder, type ConnectorDispatchResult } from '../delivery/types';
import { NEW_RELIC_ENDPOINTS, isNewRelicEndpoint, resolveNewRelicConnector } from './config';
import { primitiveAttributes } from './attributes';
import { NewRelicDeliveryError, partitionNewRelicBatch, sendNewRelicHttp } from './http-transport';

export type NewRelicMetricPoint = {
  name: string; timestamp?: number; attributes?: NewRelicAttributes;
} & ({ type: 'gauge'; value: number; intervalMs?: never } |
  { type: 'count'; value: number; intervalMs: number } |
  { type: 'summary'; value: { count: number; sum: number; min: number; max: number }; intervalMs: number });
export type NewRelicQueuedPayload = { kind: 'event'; value: Record<string, unknown> } | { kind: 'metric'; value: Record<string, unknown> };

export function createNewRelicHttpClient(config: NewRelicConnectorConfig, options: { maxQueueSize?: number; metricsEndpoint?: string } = {}) {
  const resolved = resolveNewRelicConnector(config, 'blyp-app');
  const routes = NEW_RELIC_ENDPOINTS[resolved.region];
  const resource = primitiveAttributes(Object.fromEntries(Object.entries(resolved.resourceAttributes ?? {}).filter(([key]) => !key.startsWith('entity.'))) as NewRelicAttributes);
  const queue: LogRecord[] = [];
  let binder: ConnectorDeliveryBinder | null = null;
  let boundPending = 0;
  let running: Promise<void> | undefined;
  let closed = false;
  let shutdownPromise: ReturnType<typeof flush> | undefined;
  let lastError: string | undefined;
  let failures = 0;
  let accepted = 0;
  let inFlight = 0;
  let scheduled = false;
  const capacity = options.maxQueueSize ?? 2048;
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('maxQueueSize must be a positive integer');
  const metricsEndpoint = options.metricsEndpoint ?? routes.metrics;
  const status = () => ({ events: resolved.capabilities.events, metrics: resolved.enabled && Boolean(resolved.licenseKey) && isNewRelicEndpoint(metricsEndpoint), pending: queue.length + inFlight + boundPending, accepted, failures, lastError, closed });

  async function dispatch(records: LogRecord[]): Promise<ConnectorDispatchResult> {
    try {
      for (const kind of ['event', 'metric'] as const) {
        const items = records.filter(r => r.newRelicPayload?.kind === kind).map(r => r.newRelicPayload!.value);
        const encode = (batch: Record<string, unknown>[]) => JSON.stringify(kind === 'event' ? batch : [{ metrics: batch }]);
        for (const batch of partitionNewRelicBatch(items, encode)) {
          await sendNewRelicHttp(encode(batch), {
            endpoint: kind === 'event' ? config.events?.endpoint ?? `${routes.events}/${resolved.accountId}/events` : metricsEndpoint,
            headers: resolved.headers, timeoutMs: config.telemetry?.timeoutMs,
            // The shared delivery manager owns retrying when bound.
            maxAttempts: binder ? 1 : 3,
          });
          accepted += batch.length;
        }
      }
      if (binder) boundPending = Math.max(0, boundPending - records.length);
      return { ok: true };
    } catch (error) {
      const retryable = error instanceof NewRelicDeliveryError && error.retryable;
      lastError = error instanceof NewRelicDeliveryError ? error.message : 'Invalid or oversized New Relic payload';
      return { ok: false, retryable, error: lastError, ...(error instanceof NewRelicDeliveryError ? { status: error.status, retryAfterMs: error.retryAfterMs } : {}) };
    }
  }
  async function drain(): Promise<void> {
    if (running) return running;
    running = (async () => {
      while (queue.length) {
        const records = queue.splice(0, 100);
        inFlight = records.length;
        const result = await dispatch(records);
        if (!result.ok) { failures += records.length; console.warn(`[Blyp] ${lastError}; dropped ${records.length} New Relic records`); }
        inFlight = 0;
      }
    })().finally(() => { running = undefined; });
    return running;
  }
  function enqueue(payload: NewRelicQueuedPayload) {
    if (closed) throw new Error('New Relic HTTP client is shut down');
    const record: LogRecord = { timestamp: new Date().toISOString(), level: 'info', message: 'newrelic_telemetry', newRelicPayload: payload };
    if (binder) { boundPending++; binder.enqueue('newrelic', record, client[CONNECTOR_BATCH_DISPATCH], 'http'); return; }
    if (queue.length >= capacity) { failures++; lastError = 'New Relic queue capacity exceeded'; console.warn(`[Blyp] ${lastError}`); return; }
    queue.push(record);
    if (!scheduled) { scheduled = true; queueMicrotask(() => { scheduled = false; void drain(); }); }
  }
  async function flush(options: FlushOptions = {}) {
    return boundedFlush(async () => { await drain(); if (boundPending) throw new Error('Flush the bound connector delivery manager first'); if (failures) throw new Error(lastError ?? 'New Relic delivery failed'); }, options, () => status().pending);
  }
  const client = {
    recordEvent(eventType: string, attributes: NewRelicAttributes = {}, options: { timestamp?: number } = {}) {
      if (!resolved.capabilities.events) throw new Error('New Relic events require enabled events, accountId and an ingest license key');
      if (!/^[A-Za-z0-9_:]{1,255}$/.test(eventType)) throw new TypeError('Invalid New Relic eventType');
      const timestamp = options.timestamp ?? Date.now();
      if (!Number.isFinite(timestamp)) throw new TypeError('Event timestamp must be finite');
      enqueue({ kind: 'event', value: { ...resource, ...primitiveAttributes(attributes, ['eventType', 'timestamp', 'accountId']), eventType, timestamp } });
    },
    recordMetric(point: NewRelicMetricPoint) {
      if (!status().metrics) throw new Error('New Relic metrics require enabled ingest configuration');
      if (!point.name || point.name.length >= 255) throw new TypeError('Invalid New Relic metric name');
      if (!['gauge', 'count', 'summary'].includes(point.type)) throw new TypeError('Invalid New Relic metric type');
      if (point.type !== 'gauge' && (!Number.isSafeInteger(point.intervalMs) || point.intervalMs <= 0)) throw new TypeError('Count and summary metrics require a positive intervalMs');
      if (point.type === 'summary') {
        const { count, sum, min, max } = point.value;
        // Compare the mean to avoid overflowing min/max * count. Allow only
        // floating-point rounding at the bounds, not materially invalid sums.
        const mean = count > 0 ? sum / count : 0;
        const tolerance = Number.EPSILON * Math.max(Math.abs(mean), Math.abs(min), Math.abs(max), Number.MIN_VALUE) * 4;
        if (![count, sum, min, max].every(Number.isFinite) || !Number.isSafeInteger(count) || count < 0 || min > max || (count > 0 && (mean < min - tolerance || mean > max + tolerance))) throw new TypeError('Invalid New Relic summary');
      } else if (!Number.isFinite(point.value) || (point.type === 'count' && point.value < 0)) throw new TypeError('Metric values must be finite; counts must be non-negative');
      const timestamp = point.timestamp ?? Date.now();
      if (!Number.isFinite(timestamp) || timestamp < Date.now() - 48 * 3600_000 || timestamp > Date.now() + 24 * 3600_000) throw new TypeError('Metric timestamp is outside the supported window');
      enqueue({ kind: 'metric', value: { name: point.name, type: point.type, value: point.value, timestamp,
        ...(point.type === 'gauge' ? {} : { 'interval.ms': point.intervalMs }),
        attributes: { ...resource, ...primitiveAttributes(point.attributes, ['metricName', 'timestamp', 'interval.ms', 'value', 'common', 'metrics', 'count', 'sum', 'min', 'max', 'endTimestamp', 'accountId', 'appId', 'eventType', point.name]) },
      } });
    },
    flush,
    shutdown(options: FlushOptions = {}) { closed = true; return shutdownPromise ??= flush(options); },
    getStatus: status,
    [CONNECTOR_BATCH_DISPATCH]: { dispatchKey: 'newrelic:http', dispatch, onDrop(_record: LogRecord, error: string) { boundPending = Math.max(0, boundPending - 1); failures++; lastError = error; } },
    [CONNECTOR_DELIVERY_BINDER](value: ConnectorDeliveryBinder | null) { binder = value; },
  };
  return client;
}
