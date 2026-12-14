import { createCloudSender } from '../../connectors/cloud/sender';
import type { WorkersCloudOptions } from '../../types/frameworks/workers';
import type { LogSource } from '../../shared/source-location';

const traces = new WeakMap<Request, string>();

export function requestTraceId(request: Request): string {
  const existing = traces.get(request);
  if (existing) return existing;
  const parent = /^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$/i.exec(request.headers.get('traceparent') ?? '');
  const id = parent && !/^0+$/.test(parent[1]!) && !/^0+$/.test(parent[2]!)
    ? parent[1]!.toLowerCase() : crypto.randomUUID().replaceAll('-', '');
  traces.set(request, id);
  return id;
}

// A Worker must finish its own fetches within the same request lifetime.
export function workerCloud(request: Request, options: WorkersCloudOptions) {
  const traceId = options.traceId ?? requestTraceId(request);
  const sender = createCloudSender({ cloud: options.cloud });
  return (level: string, message: string, data: Record<string, unknown>, source?: LogSource) => {
    sender.send({
      timestamp: new Date().toISOString(), level, message, traceId,
      sourceLocation: options.source ?? source, data,
    });
    const work = sender.flush().catch(() => {
      options.onDeliveryError?.();
    });
    options.waitUntil?.(work);
  };
}
