import type { OTLPNormalizedRecord, OTLPTransport } from '../../types/connectors/otlp';
import type { ResolvedOTLPConnectorConfig } from '../../types/core/config';
import { partitionNewRelicBatch, sendNewRelicHttp } from './http-transport';

export function otlpJsonAttributes(attributes: Record<string, unknown>) {
  const valueFor = (value: unknown): Record<string, unknown> => {
    if (typeof value === 'number') return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
    if (typeof value === 'boolean') return { boolValue: value };
    if (Array.isArray(value)) return { arrayValue: { values: value.map(valueFor) } };
    return { stringValue: typeof value === 'string' ? value : JSON.stringify(value) };
  };
  return Object.entries(attributes).filter(([, value]) => value != null).map(([key, value]) => ({ key, value: valueFor(value) }));
}
export function encodeNewRelicLogs(records: OTLPNormalizedRecord[], logApi = false): string {
  if (logApi) return JSON.stringify([{ logs: records.map(record => ({ timestamp: Date.parse(record.timestamp ?? '') || Date.now(), message: record.body, attributes: {
    ...record.resourceAttributes, ...record.attributes, level: record.severityText,
    ...(record.spanContext ? { 'trace.id': record.spanContext.traceId, 'span.id': record.spanContext.spanId } : {}),
  } })) }]);
  return JSON.stringify({ resourceLogs: records.map(record => ({
    resource: { attributes: otlpJsonAttributes(record.resourceAttributes) },
    scopeLogs: [{ scope: { name: 'blyp.newrelic' }, logRecords: [{
      timeUnixNano: String(BigInt(Math.trunc(Date.parse(record.timestamp ?? '') || Date.now())) * 1_000_000n),
      severityNumber: record.severityNumber, severityText: record.severityText,
      body: { stringValue: record.body }, attributes: otlpJsonAttributes(record.attributes),
      ...(record.spanContext ? { traceId: record.spanContext.traceId, spanId: record.spanContext.spanId, flags: record.spanContext.traceFlags } : {}),
    }] }],
  })) });
}
/** Buffered JSON transport with observable failures, bounded payloads and explicit shutdown. */
export function createNewRelicLogTransport(connector: ResolvedOTLPConnectorConfig, protocol?: {
  contentType: string; encode(records: OTLPNormalizedRecord[]): Uint8Array; validateResponse(body: Uint8Array): void;
}): OTLPTransport {
  const queue: OTLPNormalizedRecord[] = [];
  const batchSize = connector.logOptions?.batchSize ?? 100;
  const interval = connector.logOptions?.exportIntervalMs ?? 1000;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || !Number.isFinite(interval) || interval < 0) throw new RangeError('Invalid New Relic batching settings');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let lastError: unknown;
  let closed = false;
  const encode = (items: OTLPNormalizedRecord[]) => encodeNewRelicLogs(items, connector.logOptions?.transport === 'log-api');
  async function drain() {
    if (running) return running;
    running = (async () => {
      while (queue.length) {
        const records = queue.splice(0, batchSize);
        for (const batch of partitionNewRelicBatch(records, protocol?.encode ?? encode)) {
          const body = protocol ? protocol.encode(batch) : encode(batch);
          if (typeof body !== 'string' && body.byteLength > 900_000) throw new RangeError('New Relic protobuf batch exceeds the payload limit');
          await sendNewRelicHttp(body, { endpoint: connector.endpoint!, headers: connector.headers, timeoutMs: connector.logOptions?.timeoutMs, contentType: protocol?.contentType, validateResponse: protocol?.validateResponse });
        }
      }
    })().catch(error => { lastError = error; throw error; }).finally(() => { running = undefined; });
    return running;
  }
  async function flush() {
    clearTimeout(timer); timer = undefined;
    try { await drain(); } catch (error) { lastError = undefined; throw error; }
    if (lastError) { const error = lastError; lastError = undefined; throw error; }
  }
  return {
    emit(record) {
      if (closed) throw new Error('New Relic log transport is shut down');
      if (queue.length >= 2048) { lastError = new Error('New Relic log queue overflow'); throw lastError; }
      queue.push(record);
      if (queue.length >= batchSize) { void drain().catch(() => {}); return; }
      timer ??= setTimeout(() => { timer = undefined; void drain().catch(() => {}); }, interval);
      (timer as unknown as { unref?: () => void }).unref?.();
    },
    flush,
    async shutdown() { if (closed) return; closed = true; await flush(); },
  };
}
