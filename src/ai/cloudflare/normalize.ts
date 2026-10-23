import type { ObservabilityEvent } from 'agents/observability';
import { DEFAULT_REDACTED_KEYS, sanitizeLogValue } from '../../shared/redaction';
import type { ResolvedRedactionConfig } from '../../types/core/config';
import type { BlypCloudflareAgentsOptions } from './types';

const safeKeys = new Set([
  'requestId', 'submissionId', 'toolCallId', 'id', 'connectionId', 'workflowId',
  'serverId', 'fiberId', 'incidentId', 'runId', 'executionId',
  'method', 'toolName', 'callback', 'workflowName', 'fiberName', 'agentType',
  'eventType', 'transport', 'state', 'status', 'phase', 'stage', 'recoveryKind',
  'recoveryReason', 'trigger', 'admission',
  'streaming', 'approved', 'attempt', 'maxAttempts', 'attempts', 'count', 'code',
  'managed', 'elapsedMs', 'durationMs', 'timeoutMs', 'shortened', 'messagesPersisted',
  'removedToolCalls', 'normalizedInputs', 'runCount', 'totalTimeoutMs', 'budgetMs',
  'continuation', 'generation',
]);

const keyName = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');
const credentials = new Set([
  ...DEFAULT_REDACTED_KEYS.map(keyName),
  'continuationtoken', 'usercode', 'credentials', 'credential', 'accesstoken',
  'refreshtoken', 'clientsecret', 'authorizationcode', 'oauthcode',
]);
const encoder = new TextEncoder();

function redactURL(candidate: string): string {
  try {
    const relative = /^[/\\]{2}/.test(candidate);
    const url = relative ? new URL(candidate, 'https://blyp.invalid') : new URL(candidate);
    if (!url.username && !url.password && !url.search && !url.hash) return candidate;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return relative ? url.toString().slice(url.protocol.length) : url.toString();
  } catch {
    return '[Invalid URL]';
  }
}

function stripURL(value: string): string {
  // Include raw whitespace in password-bearing authorities: URL() accepts and
  // escapes it, so stopping at the first space could retain part of a password.
  return value.replace(/\b[a-z][a-z\d+.-]*:(?:[/\\]{0,2}[^/\\<>"'`:]*:[^/\\<>"'`]*@[^\s<>"'`]+|[^\s<>"'`]+)|[/\\]{2}(?:[^/\\<>"'`:]*:[^/\\<>"'`]*@)?[^\s<>"'`]+/gi, redactURL);
}

/** Read data fields without running application getters or following prototypes. */
export function ownValue(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function errorName(error: Error): string {
  let source: object | null = error;
  while (source) {
    const field = Object.getOwnPropertyDescriptor(source, 'name');
    if (field) return typeof field.value === 'string' ? field.value : 'Error';
    source = Object.getPrototypeOf(source);
  }
  return 'Error';
}

function safeAttributes(payload: object): Record<string, unknown> {
  const entries: Array<[string, unknown]> = [];
  for (const key of safeKeys) {
    const value = ownValue(payload, key);
    if (typeof value === 'string' || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/** Clone before redaction/exclusion and enforce credential removal even if redaction is disabled. */
function scrub(value: unknown, seen = new WeakSet<object>(), key = ''): unknown {
  if (typeof value === 'string') {
    // Native URL fields have a known boundary. Parse the complete address so
    // raw quotes/spaces in userinfo cannot be mistaken for text delimiters.
    if (/(?:url|uri|endpoint|link)$/i.test(key) && /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/i.test(value.trim())) {
      return redactURL(value.trim());
    }
    const safe = stripURL(value);
    return /(?:url|uri|endpoint|link)$/i.test(key) ? safe.split(/[?#]/, 1)[0] : safe;
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (value instanceof URL) return stripURL(URL.prototype.toString.call(value));
    if (value instanceof Date) {
      const time = Date.prototype.getTime.call(value);
      return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
    }
    if (value instanceof Error) return scrub({
      name: errorName(value), message: ownValue(value, 'message'), stack: ownValue(value, 'stack'),
    }, seen);
    if (Array.isArray(value)) return Array.from({ length: value.length }, (_, index) => scrub(ownValue(value, String(index)), seen));
    const entries: Array<[string, unknown]> = [];
    for (const name of Object.keys(value)) {
      if (credentials.has(keyName(name)) ||
          /(?:auth|authorization|authentication|oauth)(?:url|uri)$/.test(keyName(name))) continue;
      const field = Object.getOwnPropertyDescriptor(value, name);
      if (field && 'value' in field) entries.push([name, scrub(field.value, seen, name)]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

function omitPaths(value: unknown, paths: string[] = []): void {
  for (const path of paths) {
    const parts = path.split('.').filter(Boolean);
    let cursor = value;
    for (const part of parts.slice(0, -1)) {
      cursor = cursor && typeof cursor === 'object' && Object.hasOwn(cursor, part)
        ? (cursor as Record<string, unknown>)[part] : undefined;
    }
    const last = parts.at(-1);
    if (last && cursor && typeof cursor === 'object' && Object.hasOwn(cursor, last)) {
      delete (cursor as Record<string, unknown>)[last];
    }
  }
}

export function eventLevel(event: ObservabilityEvent): 'info' | 'warn' | 'error' {
  const status = ownValue(event.payload, 'status');
  if (/(?:^|[:_])(error|failed|exhausted)$/.test(event.type) || ownValue(event.payload, 'error') ||
      status === 'error' || status === 'failed') return 'error';
  return /(?:^|[:_])(retry|warning|stalled|interrupted|deadline|degraded|conflict)$/.test(event.type)
    ? 'warn' : 'info';
}

export function normalizeEvent(
  event: ObservabilityEvent,
  options: BlypCloudflareAgentsOptions,
  redact: ResolvedRedactionConfig,
): Record<string, unknown> {
  // With capture disabled, do not traverse or evaluate discarded application content.
  const payload = scrub(options.capture?.payload ? event.payload : safeAttributes(event.payload)) as Record<string, unknown>;
  const metadata = scrub(options.metadata ?? {});
  omitPaths(payload, options.exclude?.payloadPaths);
  omitPaths(metadata, options.exclude?.metadataPaths);
  const attributes = safeAttributes(payload);
  const timestamp = new Date(event.timestamp);
  const fields = sanitizeLogValue({
    type: 'ai_agent_event',
    ai: {
      sdk: 'cloudflare-agents-sdk', provider: 'cloudflare',
      operation: stripURL(options.operation ?? 'cloudflare.agent.event'),
      eventType: event.type,
      ...(event.agent === undefined ? {} : { agentName: scrub(event.agent) }),
      ...(event.name === undefined ? {} : { instanceName: scrub(event.name) }),
      timestamp: typeof event.timestamp === 'number' && Number.isFinite(timestamp.getTime())
        ? timestamp.toISOString() : new Date().toISOString(),
      ...(Object.keys(attributes).length ? { attributes } : {}),
      ...(Object.keys(metadata as object).length ? { metadata } : {}),
      ...(options.capture?.payload ? { payload } : {}),
      ...(eventLevel(event) === 'error' ? { hasError: true } : {}),
    },
  }, redact) as Record<string, unknown>;

  const configured = options.limits?.maxContentBytes;
  const maxBytes = typeof configured === 'number' && Number.isFinite(configured)
    ? Math.max(0, Math.floor(configured)) : 16_384;
  const ai = fields.ai;
  if (ai && typeof ai === 'object') {
    const data = ai as Record<string, unknown>;
    for (const key of ['attributes', 'payload', 'metadata']) {
      if (data[key] !== undefined && (maxBytes === 0 || encoder.encode(JSON.stringify(data[key])).length > maxBytes)) {
        delete data[key];
        data.truncated = true;
      }
    }
  }
  return fields;
}
