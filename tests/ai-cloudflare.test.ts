import { describe, expect, it, spyOn } from 'bun:test';
import { subscribe } from 'agents/observability';
import type { ObservabilityEvent } from 'agents/observability';
import { blypObservability } from '../src/ai/cloudflare';
import type { BlypCloudflareAgentsLogger } from '../src/ai/cloudflare';
import { createStructuredLog } from '../src/core/structured-log';

function event(type: ObservabilityEvent['type'], payload: Record<string, unknown> = {}): ObservabilityEvent {
  return { type, payload, agent: 'Support', name: 'support-1', timestamp: 1_792_411_200_000 } as ObservabilityEvent;
}

function memoryLogger() {
  const records: Record<string, any>[] = [];
  const received: Record<string, any>[] = [];
  const logger: BlypCloudflareAgentsLogger = {
    createStructuredLog(groupId, initial) {
      received.push(structuredClone(initial ?? {}));
      return createStructuredLog(groupId, { initialFields: initial, write: (payload) => records.push(payload) });
    },
  };
  return { logger, records, received };
}

describe('Cloudflare Agents observability', () => {
  it('logs native event families with source identity and distinct group IDs synchronously', () => {
    const { logger, records } = memoryLogger();
    const observer = blypObservability({ logger, forward: false, metadata: { service: 'support' } });
    const samples = [
      event('connect', { connectionId: 'conn-1' }),
      event('rpc', { method: 'weather', streaming: true }),
      event('tool:result', { toolCallId: 'call-1', toolName: 'lookup' }),
      event('schedule:execute', { callback: 'daily', id: 'schedule-1' }),
      event('workflow:approved', { workflowId: 'workflow-1' }),
      event('mcp:client:connect', { transport: 'sse', state: 'connected', url: 'https://mcp.example' }),
      event('chat:recovery:attempt', { requestId: 'req-1', attempt: 1, maxAttempts: 3 }),
      event('fiber:run:completed', { fiberId: 'fiber-1', elapsedMs: 42 }),
      event('submission:status', { submissionId: 'sub-1', status: 'completed' }),
      event('state:update'),
    ];
    for (const sample of samples) expect(observer.emit(sample)).toBeUndefined();
    expect(records).toHaveLength(samples.length);
    expect(new Set(records.map((record) => record.groupId)).size).toBe(samples.length);
    for (const [index, record] of records.entries()) {
      expect(record).toMatchObject({ type: 'ai_agent_event', level: 'info', ai: {
        sdk: 'cloudflare-agents-sdk', provider: 'cloudflare', operation: 'cloudflare.agent.event',
        eventType: samples[index]!.type, agentName: 'Support', instanceName: 'support-1',
        timestamp: new Date(samples[index]!.timestamp).toISOString(), metadata: { service: 'support' },
      } });
      expect(record.ai.payload).toBeUndefined();
    }
    expect(records[2]!.ai.attributes).toEqual({ toolCallId: 'call-1', toolName: 'lookup' });
    expect(records[5]!.ai.attributes).toEqual({ transport: 'sse', state: 'connected' });
    expect(records[7]!.ai.attributes).toEqual({ fiberId: 'fiber-1', elapsedMs: 42 });
  });

  it.each([
    ['rpc:error', { error: 'PRIVATE ERROR' }, 'error'],
    ['fiber:run:failed', {}, 'error'],
    ['chat:recovery:exhausted', {}, 'error'],
    ['action:ledger:serialize_failed', {}, 'error'],
    ['mcp:client:connect', { error: 'PRIVATE ERROR' }, 'error'],
    ['chat:turn:finish', { status: 'failed' }, 'error'],
    ['schedule:retry', {}, 'warn'],
    ['schedule:duplicate_warning', {}, 'warn'],
    ['chat:stream:stalled', {}, 'warn'],
    ['fiber:run:interrupted', {}, 'warn'],
    ['agent_tool:recovery:deadline', {}, 'warn'],
    ['chat:onstart:degraded', {}, 'warn'],
    ['action:ledger:conflict', {}, 'warn'],
    ['agent_tool:detached:live_count_warning', {}, 'warn'],
    ['message:cancel', {}, 'info'],
    ['workflow:rejected', {}, 'info'],
    ['tool:approval', { approved: false }, 'info'],
  ] as const)('maps %s severity without logging error text', (type, payload, level) => {
    const { logger, records } = memoryLogger();
    blypObservability({ logger, forward: false }).emit(event(type, payload));
    expect(records[0]!.level).toBe(level);
    expect(records[0]!.ai.hasError).toBe(level === 'error' ? true : undefined);
    expect(JSON.stringify(records)).not.toContain('PRIVATE ERROR');
  });

  it('omits email content, credentials, free text, arrays, unknown fields, and non-scalar attributes by default', () => {
    const { logger, records, received } = memoryLogger();
    const observer = blypObservability({ logger, forward: false });
    observer.emit(event('email:receive', { from: 'PRIVATE FROM', to: 'PRIVATE TO', subject: 'PRIVATE SUBJECT' }));
    observer.emit(event('mcp:client:authorize', { serverId: 'server-1', authUrl: 'https://auth.example?token=PRIVATE' }));
    observer.emit(event('rpc', { method: { content: 'PRIVATE' }, requestId: ['PRIVATE'], other: 'PRIVATE', secret: 'PRIVATE' }));
    expect(records).toHaveLength(3);
    expect(records[1]!.ai.attributes).toEqual({ serverId: 'server-1' });
    expect(JSON.stringify(received)).not.toContain('PRIVATE');
  });

  it('sanitizes opt-in payloads and metadata before handing them to a custom logger', () => {
    const { logger, received } = memoryLogger();
    const sample = event('mcp:client:connect', {
      url: 'https://user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
      text: 'See https://user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
      endpoint: '/api?token=PRIVATE#PRIVATE',
      nested: { auth_url: 'PRIVATE', authorizationURI: 'PRIVATE', pass_word: 'PRIVATE',
        authorization: 'PRIVATE', continuationToken: 'PRIVATE', user_code: 'PRIVATE', public: 'kept' },
    });
    const before = structuredClone(sample);
    blypObservability({ logger, forward: false, capture: { payload: true }, redact: { keys: [] },
      metadata: { password: 'PRIVATE', client_secret: 'PRIVATE', link: 'https://user:PRIVATE@site.example/?PRIVATE#PRIVATE', public: 'kept' },
    }).emit(sample);
    const record = received[0]!;
    expect(JSON.stringify(record)).not.toContain('PRIVATE');
    expect(record.ai.payload.url).toBe('https://api.example/path');
    expect(record.ai.payload.text).toBe('See https://api.example/path');
    expect(record.ai.payload.endpoint).toBe('/api');
    expect(record.ai.payload.nested).toEqual({ public: 'kept' });
    expect(record.ai.metadata).toEqual({ link: 'https://site.example/', public: 'kept' });
    expect(sample).toEqual(before);
  });

  it('applies path exclusions to attributes and payloads and redacts complete records before logging', () => {
    const { logger, received } = memoryLogger();
    const sample = event('tool:result', { toolName: 'lookup', toolCallId: 'PRIVATE', result: { private: 'PRIVATE', answer: '42' } });
    blypObservability({ logger, forward: false, capture: { payload: true },
      metadata: { private: 'PRIVATE', tenant: 'redact-me' },
      exclude: { payloadPaths: ['toolCallId', 'result.private'], metadataPaths: ['private'] },
      redact: { paths: ['ai.metadata.tenant'] },
    }).emit(sample);
    expect(received[0]!.ai.attributes).toEqual({ toolName: 'lookup' });
    expect(received[0]!.ai.payload.result).toEqual({ answer: '42' });
    expect(received[0]!.ai.metadata.tenant).toBe('[REDACTED]');
    expect(JSON.stringify(received)).not.toContain('PRIVATE');
    expect(sample.payload).toHaveProperty('toolCallId', 'PRIVATE');
  });

  it('forwards original events once even when Blyp filters or logging failures suppress records', () => {
    const { logger, records } = memoryLogger();
    const forwarded: ObservabilityEvent[] = [];
    const observer = blypObservability({ logger, events: ['rpc', 'tool:result'],
      exclude: { toolNames: ['hidden'] }, forward: { emit(sample) { forwarded.push(sample); } } });
    const samples = [event('rpc', { method: 'allowed' }), event('connect'), event('tool:result', { toolName: 'hidden' })];
    samples.forEach((sample) => observer.emit(sample));
    expect(records).toHaveLength(1);
    expect(forwarded).toEqual(samples);
    expect(forwarded[0]).toBe(samples[0]);
    for (const events of [false, []] as const) {
      blypObservability({ logger, events, forward: { emit(sample) { forwarded.push(sample); } } }).emit(event('rpc'));
    }
    expect(records).toHaveLength(1);
    expect(forwarded).toHaveLength(5);
  });

  it('preserves the real default diagnostics channel and allows disabling forwarding', () => {
    const { logger, records } = memoryLogger();
    const forwarded: ObservabilityEvent[] = [];
    const unsub = subscribe('rpc', (sample) => forwarded.push(sample));
    try {
      const sample = event('rpc', { method: 'native' });
      blypObservability({ logger }).emit(sample);
      blypObservability({ logger, events: false }).emit(sample);
      blypObservability({ logger, forward: false }).emit(sample);
      expect(forwarded).toEqual([sample, sample]);
      expect(records).toHaveLength(2);
    } finally { unsub(); }
  });

  it('isolates logger and forwarding failures and warns at most once without contents', () => {
    const warning = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { logger, records } = memoryLogger();
      const observer = blypObservability({ logger, forward: { emit() { throw new Error('PRIVATE'); } } });
      observer.emit(event('rpc'));
      observer.emit(event('rpc'));
      expect(records).toHaveLength(2);
      expect(warning).toHaveBeenCalledTimes(1);
      const forwarded: ObservabilityEvent[] = [];
      const broken = blypObservability({ logger: { createStructuredLog() { throw new Error('PRIVATE'); } },
        forward: { emit(sample) { forwarded.push(sample); } } });
      expect(() => { broken.emit(event('rpc')); broken.emit(event('rpc')); }).not.toThrow();
      expect(forwarded).toHaveLength(2);
      expect(warning).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(warning.mock.calls)).not.toContain('PRIVATE');
    } finally { warning.mockRestore(); }
  });

  it('uses Workers console output with the matching severity', () => {
    const info = spyOn(console, 'info').mockImplementation(() => {});
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const observer = blypObservability({ forward: false });
      observer.emit(event('connect'));
      observer.emit(event('schedule:retry'));
      observer.emit(event('rpc:error', { error: 'PRIVATE' }));
      expect(info).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0]![1]).toMatchObject({ type: 'ai_agent_event' });
      expect(JSON.stringify(error.mock.calls)).not.toContain('PRIVATE');
    } finally { info.mockRestore(); warn.mockRestore(); error.mockRestore(); }
  });

  it('omits optional data over byte limits, including tiny/zero budgets, without losing the event', () => {
    for (const maxContentBytes of [0, -1, 1, 16.9]) {
      const { logger, records, received } = memoryLogger();
      blypObservability({ logger, forward: false, capture: { payload: true }, metadata: { large: '😃'.repeat(20) },
        limits: { maxContentBytes },
      }).emit(event('rpc', { method: 'large'.repeat(20) }));
      expect(records[0]!.ai).toMatchObject({ eventType: 'rpc', truncated: true });
      for (const key of ['attributes', 'metadata', 'payload']) expect(received[0]!.ai[key]).toBeUndefined();
    }
    const { logger, records } = memoryLogger();
    const size = new TextEncoder().encode(JSON.stringify({ method: '😃' })).length;
    blypObservability({ logger, forward: false, limits: { maxContentBytes: size } }).emit(event('rpc', { method: '😃' }));
    expect(records[0]!.ai.attributes).toEqual({ method: '😃' });
    expect(records[0]!.ai.truncated).toBeUndefined();
  });

  it.each([NaN, Infinity, -Infinity])('uses the default budget for invalid limit %s', (maxContentBytes) => {
    const { logger, records } = memoryLogger();
    blypObservability({ logger, forward: false, limits: { maxContentBytes } }).emit(event('rpc', { method: 'ok' }));
    expect(records[0]!.ai.attributes).toEqual({ method: 'ok' });
  });

  it('supports interleaved instances, absent identities, and invalid timestamps without shared event state', () => {
    const { logger, records } = memoryLogger();
    const observer = blypObservability({ logger, forward: false, operation: 'support.events' });
    const first = event('rpc', { requestId: 'first' });
    const second = { ...event('rpc', { requestId: 'second' }), name: 'support-2' };
    observer.emit(first); observer.emit(second); observer.emit(first);
    const before = Date.now();
    observer.emit({ type: 'destroy', payload: {}, timestamp: NaN });
    expect(records.slice(0, 3).map((record) => record.ai.instanceName)).toEqual(['support-1', 'support-2', 'support-1']);
    expect(records[3]!.ai.agentName).toBeUndefined();
    expect(records[3]!.ai.instanceName).toBeUndefined();
    expect(Date.parse(records[3]!.ai.timestamp)).toBeGreaterThanOrEqual(before);
    expect(records[3]!.ai.operation).toBe('support.events');
  });

  it('handles cycles and prevents exclusion paths from traversing prototypes', () => {
    const { logger, received } = memoryLogger();
    const payload: Record<string, unknown> = { method: 'safe' };
    const cycle: unknown[] = []; cycle.push(cycle); payload.cycle = cycle;
    blypObservability({ logger, forward: false, capture: { payload: true },
      exclude: { payloadPaths: ['__proto__.toString', 'constructor.prototype.toString'] },
    }).emit(event('rpc', payload));
    expect(received[0]!.ai.payload.cycle).toEqual(['[Circular]']);
    expect(Object.prototype.toString).toBeFunction();
  });

  it('cannot bypass custom redaction with prototype-like metadata or payload keys', () => {
    const { logger, received } = memoryLogger();
    const data = JSON.parse('{"__proto__":{},"customerEmail":"PRIVATE"}');
    const sample = event('rpc', { ...data, method: 'run' });
    blypObservability({ logger, forward: false, capture: { payload: true }, metadata: data,
      redact: { keys: ['customerEmail'] },
    }).emit(sample);
    expect(received).toHaveLength(1);
    expect(received[0]!.ai.metadata.customerEmail).toBe('[REDACTED]');
    expect(received[0]!.ai.payload.customerEmail).toBe('[REDACTED]');
    expect(JSON.stringify(received)).not.toContain('PRIVATE');
    expect(data.customerEmail).toBe('PRIVATE');
  });

  it.each([
    '//user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
    'See //user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
    'https:user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
    'https:/user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
    String.raw`https:\user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE`,
    String.raw`\\user:PRIVATE@api.example/path?token=PRIVATE#PRIVATE`,
    'https://user:PRIVATE PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
    'See https://user:PRIVATE PRIVATE@api.example/path?token=PRIVATE#PRIVATE',
  ])('strips credentials from URL variant %s', (url) => {
    const { logger, received } = memoryLogger();
    blypObservability({ logger, forward: false, capture: { payload: true }, metadata: { link: url } })
      .emit(event('mcp:client:connect', { url, text: url }));
    expect(received).toHaveLength(1);
    expect(JSON.stringify(received)).not.toContain('PRIVATE');
    expect(JSON.stringify(received)).toContain('api.example/path');
  });

  it('does not traverse discarded fields or run application getters with default capture', () => {
    const { logger, records } = memoryLogger();
    let accessed = false;
    const ignored = { get content() { accessed = true; throw new Error('PRIVATE'); } };
    const payload = { method: 'run', requestId: ignored,
      get discarded() { accessed = true; throw new Error('PRIVATE'); },
    };
    blypObservability({ logger, forward: false }).emit(event('rpc', payload));
    expect(accessed).toBe(false);
    expect(records).toHaveLength(1);
    expect(records[0]!.ai.attributes).toEqual({ method: 'run' });
  });

  it('parses complete URL fields with unescaped quotes or whitespace in userinfo', () => {
    const { logger, received } = memoryLogger();
    blypObservability({ logger, forward: false, capture: { payload: true },
      metadata: { link: `https://user:PRIVATE ' PRIVATE@api.example/path?token=PRIVATE` },
    }).emit(event('mcp:client:connect', { url: `https://user:PRIVATE " PRIVATE@api.example/path?token=PRIVATE` }));
    expect(received[0]!.ai.payload.url).toBe('https://api.example/path');
    expect(received[0]!.ai.metadata.link).toBe('https://api.example/path');
    expect(JSON.stringify(received)).not.toContain('PRIVATE');
  });

  it('strips query strings and fragments from opaque URL schemes in captured text', () => {
    const { logger, received } = memoryLogger();
    blypObservability({ logger, forward: false, capture: { payload: true } }).emit(event('rpc', {
      text: 'See mailto:user@example.com?token=PRIVATE#PRIVATE or custom:resource?token=PRIVATE#PRIVATE',
      diagnostic: 'Error:UNCHANGED',
    }));
    expect(received[0]!.ai.payload.text).toBe('See mailto:user@example.com or custom:resource');
    expect(received[0]!.ai.payload.diagnostic).toBe('Error:UNCHANGED');
  });

  it('skips accessors in opt-in payloads and metadata without running application code', () => {
    const { logger, received } = memoryLogger();
    let accessed = false;
    const data = { kept: 'ok', get hidden() { accessed = true; throw new Error('PRIVATE'); } };
    blypObservability({ logger, forward: false, capture: { payload: true }, metadata: data }).emit(event('rpc', data));
    expect(accessed).toBe(false);
    expect(received[0]!.ai.payload).toEqual({ kept: 'ok' });
    expect(received[0]!.ai.metadata).toEqual({ kept: 'ok' });
  });

  it('serializes built-in values without calling application overrides or accessors', () => {
    const { logger, received } = memoryLogger();
    const date = new Date('2026-10-23T00:00:00.000Z');
    const url = new URL('https://user:PRIVATE@example.com/path?token=PRIVATE');
    const error = new Error('safe message');
    const fail = () => { throw new Error('Application code must not run'); };
    Object.defineProperty(date, 'getTime', { get: fail });
    Object.defineProperty(url, 'toString', { get: fail });
    Object.defineProperty(error, 'name', { get: fail });
    blypObservability({ logger, forward: false, metadata: { date, url, error } }).emit(event('rpc'));
    expect(received).toHaveLength(1);
    expect(received[0]!.ai.metadata.date).toBe('2026-10-23T00:00:00.000Z');
    expect(received[0]!.ai.metadata.url).toBe('https://example.com/path');
    expect(received[0]!.ai.metadata.error.message).toBe('safe message');
    expect(JSON.stringify(received)).not.toContain('PRIVATE');
  });

  it('preserves inherited Error names without invoking custom name getters', () => {
    const { logger, received } = memoryLogger();
    class CustomTypeError extends TypeError {}
    blypObservability({ logger, forward: false, metadata: {
      typed: new TypeError('typed'), custom: new CustomTypeError('custom'),
    } }).emit(event('rpc'));
    expect(received[0]!.ai.metadata.typed.name).toBe('TypeError');
    expect(received[0]!.ai.metadata.custom.name).toBe('TypeError');
  });

  it('applies custom redaction once and keeps default console data within the configured byte budget', () => {
    const info = spyOn(console, 'info').mockImplementation(() => {});
    try {
      blypObservability({ forward: false, metadata: { value: 'a' }, redact: { patterns: [/a/g] },
        limits: { maxContentBytes: 40 },
      }).emit(event('rpc'));
      const record = info.mock.calls[0]![1] as { ai: { metadata: { value: string } } };
      expect(record.ai.metadata.value).toBe('[REDACTED:pattern]');
      expect(new TextEncoder().encode(JSON.stringify(record.ai.metadata)).length).toBeLessThanOrEqual(40);
    } finally { info.mockRestore(); }
  });

  it('consumes asynchronous observer failures while keeping emit synchronous', async () => {
    const { logger, records } = memoryLogger();
    const warning = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const observer = blypObservability({ logger, forward: { async emit() { throw new Error('PRIVATE'); } } });
      expect(observer.emit(event('rpc'))).toBeUndefined();
      expect(observer.emit(event('rpc'))).toBeUndefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(records).toHaveLength(2);
      expect(warning).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warning.mock.calls)).not.toContain('PRIVATE');
    } finally { warning.mockRestore(); }
  });

  it('consumes rejected promises from JavaScript custom logger emit methods', async () => {
    const { logger } = memoryLogger();
    const warning = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const observer = blypObservability({ forward: false, logger: {
        createStructuredLog(groupId, fields) {
          const structured = logger.createStructuredLog(groupId, fields);
          // JavaScript consumers can return a promise despite the synchronous type contract.
          structured.emit = (async () => { throw new Error('PRIVATE'); }) as unknown as typeof structured.emit;
          return structured;
        },
      } });
      expect(observer.emit(event('rpc'))).toBeUndefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(warning).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warning.mock.calls)).not.toContain('PRIVATE');
    } finally { warning.mockRestore(); }
  });
});
