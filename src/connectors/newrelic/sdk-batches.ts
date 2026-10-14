import type { ResourceMetrics } from '@opentelemetry/sdk-metrics';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

const MAX_BYTES = 900_000;
function partition<T>(items: T[], size: (items: T[]) => number): T[][] {
  const output: T[][] = [];
  let group: T[] = [];
  for (const item of items) {
    if (size([item]) > MAX_BYTES) throw new RangeError('A New Relic SDK record exceeds the payload limit');
    if (group.length && size([...group, item]) > MAX_BYTES) { output.push(group); group = []; }
    group.push(item);
  }
  if (group.length) output.push(group);
  return output;
}
export function partitionSpans(spans: ReadableSpan[], encode: (spans: ReadableSpan[]) => Uint8Array | undefined): ReadableSpan[][] {
  return partition(spans, items => encode(items)?.byteLength ?? 0);
}
export function partitionMetrics(metrics: ResourceMetrics, encode: (metrics: ResourceMetrics) => Uint8Array | undefined): ResourceMetrics[] {
  if ((encode(metrics)?.byteLength ?? 0) <= MAX_BYTES) return [metrics];
  const scopes: ResourceMetrics['scopeMetrics'] = [];
  for (const scope of metrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      for (const point of metric.dataPoints) {
        scopes.push({ ...scope, metrics: [{ ...metric, dataPoints: [point] } as typeof metric] });
      }
    }
  }
  return partition(scopes, items => encode({ ...metrics, scopeMetrics: items })?.byteLength ?? 0)
    .map(items => ({ ...metrics, scopeMetrics: items }));
}
