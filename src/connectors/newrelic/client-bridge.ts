import { primitiveAttributes } from './attributes';
import { normalizeError, normalizeLogValue, serializeLogMessage } from '../../shared/log-value';
import { resolveRedactionConfig, sanitizeLogValue, sanitizeLogMessage } from '../../shared/redaction';
import type { ClientLogger } from '../../types/frameworks/client';
import type { NewRelicAttributes } from '../../types/core/config';

export type NewRelicClientDelivery = 'agent' | 'backend' | 'both';
export interface NewRelicClientLoggerOptions {
  delivery?: NewRelicClientDelivery;
  backend?: ClientLogger;
  attributes?: NewRelicAttributes;
}
export interface NewRelicClientBridge {
  log(message: string, level: 'debug' | 'info' | 'warn' | 'error', attributes: NewRelicAttributes): void;
  noticeError(error: Error, attributes?: NewRelicAttributes): void | Promise<void>;
  recordEvent(eventType: string, attributes?: NewRelicAttributes): void;
  setUserId(id: string | null): void;
  setAttribute(name: string, value: string | number | boolean | null): void;
  breadcrumb(name: string, attributes?: NewRelicAttributes): void;
  getStatus(): { available: boolean; delivery: 'agent-managed'; flushSupported: false; shutdownSupported: false };
  flush(): { status: 'unsupported'; reason: 'agent-managed' };
  shutdown(): { status: 'unsupported'; reason: 'agent-managed' };
}
export function unsupportedAgentLifecycle() { return { status: 'unsupported' as const, reason: 'agent-managed' as const }; }
export function agentStatus(available: boolean) { return { available, delivery: 'agent-managed' as const, flushSupported: false as const, shutdownSupported: false as const }; }
export function sanitizedClientError(error: unknown): Error {
  const safe = sanitizeLogValue(normalizeError(error instanceof Error ? error : new Error(String(error))), resolveRedactionConfig()) as { name?: string; message?: string; stack?: string };
  const result = new Error(safe.message ?? 'Application error');
  result.name = safe.name ?? 'Error'; result.stack = safe.stack;
  return result;
}
export function createAgentLogger(bridge: NewRelicClientBridge, options: NewRelicClientLoggerOptions = {}, bindings: NewRelicAttributes = {}): ClientLogger {
  const delivery = options.delivery ?? 'agent';
  if (delivery !== 'agent' && !options.backend) throw new TypeError('Backend delivery requires a Blyp client/Expo logger');
  const redact = resolveRedactionConfig();
  const attributes = primitiveAttributes({ ...options.attributes, ...bindings });
  const backend = Object.keys(attributes).length ? options.backend?.child(attributes) : options.backend;
  function write(level: 'debug' | 'info' | 'warn' | 'error', message: unknown, ...args: unknown[]) {
    const safeMessage = sanitizeLogMessage(serializeLogMessage(message), redact);
    const attrs = sanitizeLogValue({ ...attributes, ...(args.length ? { 'blyp.payload': JSON.stringify(sanitizeLogValue(normalizeLogValue(args), redact)) } : {}) }, redact) as NewRelicAttributes;
    if (delivery !== 'backend') bridge.log(safeMessage, level, attrs);
    if (delivery !== 'agent') backend![level](safeMessage, ...sanitizeLogValue(args, redact) as unknown[]);
  }
  return {
    info: (message, ...args) => write('info', message, ...args),
    success: (message, ...args) => write('info', message, ...args),
    debug: (message, ...args) => write('debug', message, ...args),
    warning: (message, ...args) => write('warn', message, ...args),
    warn: (message, ...args) => write('warn', message, ...args),
    error: (message, ...args) => write('error', message, ...args),
    critical: (message, ...args) => write('error', message, ...args),
    table: (message, data) => write('info', message, data),
    child: child => createAgentLogger(bridge, options, { ...bindings, ...sanitizeLogValue(child, redact) as NewRelicAttributes }),
  };
}

export function sanitizeClientMessage(message: string): string { return sanitizeLogMessage(message, resolveRedactionConfig()); }
