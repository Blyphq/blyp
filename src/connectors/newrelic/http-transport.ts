import { gzipSync, strToU8 } from 'fflate';

export class NewRelicDeliveryError extends Error {
  constructor(public readonly status?: number, public readonly retryable = false, public readonly retryAfterMs = 0) {
    super(status === undefined ? 'New Relic request failed or timed out' : `New Relic HTTP ${status}`);
    this.name = 'NewRelicDeliveryError';
  }
}
export interface NewRelicHttpOptions {
  endpoint: string;
  headers: Record<string, string>;
  timeoutMs?: number;
  maxAttempts?: number;
  compression?: boolean;
  contentType?: string;
  validateResponse?: (body: Uint8Array) => void;
}
export function retryAfterMillis(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.min(60_000, Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()) || 0);
}
/** No response bodies, URLs, credentials, or arbitrary fetch errors escape diagnostics. */
export async function sendNewRelicHttp(body: string | Uint8Array, options: NewRelicHttpOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be positive and finite');
  const input = typeof body === 'string' ? strToU8(body) : body;
  const bytes = options.compression === false ? input : gzipSync(input);
  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let failure: NewRelicDeliveryError;
    try {
      const response = await fetch(options.endpoint, {
        method: 'POST', headers: {
          'content-type': options.contentType ?? 'application/json',
          ...(options.compression === false ? {} : { 'content-encoding': 'gzip' }),
          ...options.headers,
        }, body: bytes as BodyInit, signal: controller.signal,
      });
      if (response.ok) {
        // OTLP can accept a request while rejecting individual records.
        if (options.validateResponse) options.validateResponse(new Uint8Array(await response.arrayBuffer()));
        else if (response.headers.get('content-type')?.includes('json')) {
          const text = await response.text();
          if (text) {
            let parsed: { partialSuccess?: { rejectedLogRecords?: number | string } };
            try { parsed = JSON.parse(text); } catch { throw new NewRelicDeliveryError(response.status); }
            if (Number(parsed.partialSuccess?.rejectedLogRecords ?? 0) > 0) throw new NewRelicDeliveryError(response.status);
          }
        } else await response.body?.cancel();
        return;
      }
      failure = new NewRelicDeliveryError(response.status, response.status === 408 || response.status === 429 || response.status >= 500, retryAfterMillis(response.headers.get('retry-after')));
      await response.body?.cancel();
    } catch (error) { failure = error instanceof NewRelicDeliveryError ? error : new NewRelicDeliveryError(undefined, true); }
    finally { clearTimeout(timer); }
    if (!failure.retryable || attempt >= (options.maxAttempts ?? 3)) throw failure;
    await new Promise(resolve => setTimeout(resolve, Math.max(failure.retryAfterMs, Math.floor(Math.random() * Math.min(5000, 250 * 2 ** (attempt - 1))))));
  }
}

/** Partition by actual encoded JSON bytes, leaving room for protocol wrappers. */
export function partitionNewRelicBatch<T>(items: T[], encode: (items: T[]) => string | Uint8Array, maxBytes = 900_000): T[][] {
  const byteSize = (value: string | Uint8Array) => typeof value === 'string' ? strToU8(value).length : value.byteLength;
  const batches: T[][] = [];
  let batch: T[] = [];
  for (const item of items) {
    if (byteSize(encode([item])) > maxBytes) throw new RangeError('New Relic record exceeds the maximum payload size');
    if (batch.length && byteSize(encode([...batch, item])) > maxBytes) { batches.push(batch); batch = []; }
    batch.push(item);
  }
  if (batch.length) batches.push(batch);
  return batches;
}
