import { describe, expect, it, spyOn } from 'bun:test';
import { blypHook } from '../src/ai/eve';
import { eveSession, memoryLogger } from './helpers/eve';

const coordinates = { turnId: 'turn_0', stepIndex: 0, sequence: 0 };

describe('Eve tracing', () => {
  it('aggregates steps, pauses durably, restores a fresh hook, and uses event timing', async () => {
    const { logger, records } = memoryLogger();
    const session = eveSession();
    let hook = blypHook({ logger, capture: { input: true, output: true, reasoning: true } });
    await session.send(hook, 'turn.started', coordinates);
    await session.send(hook, 'message.received', { ...coordinates, message: 'Hello' });
    await session.send(hook, 'step.started', { ...coordinates, modelId: 'openai/test' });
    await session.send(hook, 'message.appended', { ...coordinates, messageDelta: 'old draft' }, '2026-10-18T10:00:01.000Z');
    await session.send(hook, 'message.completed', { ...coordinates, message: 'Checking.', finishReason: 'tool-calls' });
    await session.send(hook, 'step.completed', { ...coordinates, finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, costUsd: 0.1 } });
    await session.send(hook, 'turn.waiting', { ...coordinates, on: 'input', usage: { inputTokens: 9999 } });
    expect(records).toHaveLength(0);
    const saved = session.saved();
    expect(JSON.stringify(saved)).not.toContain('never-persist-this');
    session.restore(saved);
    hook = blypHook({ logger, capture: { input: true, output: true, reasoning: true } });
    const second = { ...coordinates, stepIndex: 1 };
    await session.send(hook, 'step.started', { ...second, modelId: 'openai/test' });
    await session.send(hook, 'reasoning.completed', { ...second, reasoning: 'Reasoned answer' });
    await session.send(hook, 'message.completed', { ...second, message: 'Done.', finishReason: 'stop' });
    await session.send(hook, 'step.completed', { ...second, finishReason: 'stop', usage: { inputTokens: 20, outputTokens: 4, costUsd: 0.2 } });
    await session.send(hook, 'turn.completed', coordinates, '2026-10-18T11:00:00.000Z');
    await session.send(hook, 'turn.completed', coordinates);
    await session.send(hook, 'session.completed', {});
    expect(records).toHaveLength(1);
    const ai = records[0].ai;
    expect(ai.sdk).toBe('eve-sdk');
    expect(ai.model).toBe('openai/test');
    expect(ai.output).toBe('Checking.\nDone.');
    expect(ai.reasoning).toBe('Reasoned answer');
    expect(ai.usage).toMatchObject({ inputTokens: 30, outputTokens: 7, totalTokens: 37, cachedInputTokens: 2 });
    expect(ai.timing).toMatchObject({ durationMs: 3_600_000, msToFirstChunk: 1000 });
    expect(ai.metadata).toMatchObject({ stepCount: 2, waitingCount: 1, costUsd: 0.30000000000000004, cacheWriteTokens: 1, outcome: 'completed' });
    expect(session.saved()[0][1]).toEqual({ version: 1, finalizedTurnId: 'turn_0' });
  });

  it('isolates sessions, emits consecutive turns and preserves resolver overrides and lineage', async () => {
    const { logger, records } = memoryLogger();
    const seen: unknown[] = [];
    const hook = blypHook({ logger, provider: 'static', model: 'static', metadata: { sessionId: 'forged' },
      resolveTurn(identity) { seen.push(identity); return { provider: 'resolved', model: 'resolved-model', operation: 'support.run', metadata: { turnId: 'forged', tag: 'ok' } }; },
      hooks: { onFinish(ctx) { ctx.setMetadata({ outcome: 'forged', sessionId: 'forged' }); } },
    });
    const a = eveSession('a');
    const b = eveSession('b', { sessionId: 'parent', callId: 'call-1', rootSessionId: 'root', turn: { id: 'parent-turn', sequence: 0 } });
    await a.send(hook, 'turn.started', coordinates);
    await b.send(hook, 'turn.started', coordinates);
    await a.send(hook, 'step.started', { ...coordinates, modelId: 'runtime' });
    await b.send(hook, 'turn.cancelled', coordinates);
    await a.send(hook, 'turn.completed', coordinates);
    await a.send(hook, 'turn.started', { turnId: 'turn_1', sequence: 1 });
    await a.send(hook, 'turn.completed', { turnId: 'turn_1', sequence: 1 });
    expect(records).toHaveLength(3);
    expect(new Set(records.map((record) => record.id)).size).toBe(3);
    expect(records[0].ai.metadata).toMatchObject({ sessionId: 'b', parentSessionId: 'parent', parentTurnId: 'parent-turn', rootSessionId: 'root', outcome: 'cancelled' });
    expect(records[1].ai).toMatchObject({ provider: 'resolved', model: 'resolved-model', operation: 'support.run' });
    expect(records[1].ai.metadata).toMatchObject({ sessionId: 'a', turnId: 'turn_0', outcome: 'completed', tag: 'ok' });
    expect(JSON.stringify(seen)).not.toContain('auth');
  });

  it('captures tools, replaces partial snapshots and waits for asynchronous task settlement', async () => {
    const { logger, records } = memoryLogger();
    const hook = blypHook({ logger, capture: { toolInputs: true, toolOutputs: true } });
    const session = eveSession();
    await session.send(hook, 'turn.started', coordinates);
    await session.send(hook, 'actions.requested', { ...coordinates, actions: [{ kind: 'tool-call', callId: 'c1', toolName: 'lookup', input: { city: 'Nairobi', password: 'secret' } }] });
    await session.send(hook, 'action.partial', { ...coordinates, result: { kind: 'tool-result', callId: 'c1', toolName: 'lookup', output: 'draft' } });
    await session.send(hook, 'action.result', { ...coordinates, status: 'completed', result: { kind: 'tool-result', callId: 'c1', toolName: 'lookup', output: 'sunny' } });
    await session.send(hook, 'task.started', { turnId: 'turn_0', taskId: 't1', callId: 'c2', name: 'research', kind: 'agent' });
    await session.send(hook, 'agent.started', { turnId: 'turn_0', callId: 'c2', name: 'research', taskId: 't1', sessionId: 'child', streamPath: '/private-path' });
    await session.send(hook, 'action.result', { ...coordinates, status: 'completed', result: { kind: 'tool-result', callId: 'c2', toolName: 'research', output: { taskId: 't1' } } });
    const saved = JSON.stringify(session.saved());
    expect(saved).not.toContain('"password":"secret"');
    expect(saved).not.toContain('/private-path');
    expect(saved).not.toContain('"output":{"taskId"');
    await session.send(hook, 'task.settled', { turnId: 'turn_0', taskId: 't1', callId: 'c2', name: 'research', kind: 'agent', status: 'completed', output: 'Report' });
    await session.send(hook, 'turn.completed', coordinates);
    expect(records[0].ai.tools).toMatchObject([
      { id: 'c1', name: 'lookup', status: 'completed', input: { city: 'Nairobi', password: '[REDACTED]' }, output: 'sunny' },
      { id: 'c2', name: 'research', status: 'completed', output: 'Report' },
    ]);
    expect(records[0].ai.metadata.childSessions).toEqual([{ sessionId: 'child', callId: 'c2', taskId: 't1' }]);
  });

  it('keeps content out of durable state and logs by default, even with stream capture', async () => {
    const { logger, records } = memoryLogger();
    const hook = blypHook({ logger, capture: { streamEvents: true } });
    const session = eveSession();
    await session.send(hook, 'message.received', { ...coordinates, message: 'PRIVATE INPUT' });
    await session.send(hook, 'message.appended', { ...coordinates, messageDelta: 'PRIVATE OUTPUT' });
    await session.send(hook, 'reasoning.completed', { ...coordinates, reasoning: 'PRIVATE REASONING' });
    await session.send(hook, 'authorization.required', { ...coordinates, authorization: { url: 'PRIVATE URL', userCode: 'PRIVATE CODE' } });
    await session.send(hook, 'action.input.appended', { ...coordinates, callId: 'call', toolName: 'lookup', inputTextDelta: 'PRIVATE PARTIAL JSON' });
    await session.send(hook, 'action.result', { ...coordinates, status: 'failed', error: { code: 'FAIL', message: 'PRIVATE ERROR' }, result: { kind: 'tool-result', callId: 'call', toolName: 'lookup', isError: true, output: 'PRIVATE TOOL' } });
    expect(JSON.stringify(session.saved())).not.toContain('PRIVATE');
    await session.send(hook, 'turn.failed', { ...coordinates, code: 'MODEL_ERROR', message: 'PRIVATE FAILURE' });
    await session.send(hook, 'session.failed', { code: 'MODEL_ERROR', message: 'PRIVATE FAILURE' });
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain('PRIVATE');
    expect(records[0]).toMatchObject({ level: 'error', ai: { metadata: { outcome: 'failed', incompleteStart: true } } });
    expect(records[0].ai.usage).toBeUndefined();
  });

  it('honors exclusions and redacts before persisting, including callback metadata', async () => {
    const { logger, records } = memoryLogger();
    const session = eveSession();
    const hook = blypHook({ logger, capture: { input: true, output: true, toolInputs: true, toolOutputs: true },
      metadata: { password: 'metadata-secret', private: 'metadata-excluded' },
      exclude: { metadataPaths: ['private'], requestPaths: ['private'], responsePaths: ['private'], toolNames: ['hidden'] },
      hooks: { onStart(ctx) { ctx.setMetadata({ authorization: 'Bearer secret', token: 'callback-secret' }); } },
    });
    await session.send(hook, 'turn.started', coordinates);
    await session.send(hook, 'actions.requested', { ...coordinates, actions: [
      { kind: 'tool-call', callId: 'c', toolName: 'lookup', input: { private: 'input-excluded', password: 'input-secret', auth: { userCode: 'challenge' } } },
      { kind: 'tool-call', callId: 'hidden', toolName: 'hidden', input: { value: 'hidden-content' } },
    ] });
    await session.send(hook, 'result.completed', { ...coordinates, result: { private: 'output-excluded', answer: '42', apiKey: 'output-secret' } });
    const persisted = JSON.stringify(session.saved());
    for (const secret of ['metadata-secret', 'metadata-excluded', 'callback-secret', 'input-excluded', 'input-secret', 'challenge', 'hidden-content', 'output-excluded', 'output-secret']) expect(persisted).not.toContain(secret);
    await session.send(hook, 'turn.completed', coordinates);
    expect(records[0].ai.output).toEqual({ answer: '42', apiKey: '[REDACTED]' });
    expect(records[0].ai.tools).toHaveLength(1);
  });

  it('bounds retained content and tool/block counts while continuing usage totals', async () => {
    const { logger, records } = memoryLogger();
    const session = eveSession();
    const hook = blypHook({ logger, limits: { maxContentBytes: 256, maxEvents: 3, maxToolCalls: 2 }, capture: { output: true, streamEvents: true, toolInputs: true } });
    await session.send(hook, 'turn.started', coordinates);
    for (let i = 0; i < 12; i++) {
      await session.send(hook, 'message.completed', { ...coordinates, sequence: i, message: 'x'.repeat(5000), finishReason: 'tool-calls' });
      await session.send(hook, 'actions.requested', { ...coordinates, actions: [{ kind: 'tool-call', callId: `c${i}`, toolName: 'lookup', input: { value: 'x'.repeat(5000) } }] });
      await session.send(hook, 'step.completed', { ...coordinates, stepIndex: i, finishReason: 'stop', usage: { inputTokens: 1 } });
    }
    const turn = session.saved()[0][1].turn;
    expect(turn.messages.length).toBeLessThanOrEqual(3);
    expect(turn.snapshot.toolCalls.length).toBeLessThanOrEqual(2);
    expect(turn.snapshot.events.length).toBeLessThanOrEqual(3);
    expect(JSON.stringify(turn).length).toBeLessThan(4000);
    await session.send(hook, 'turn.completed', coordinates);
    expect(records[0].ai.metadata.truncated).toBe(true);
    expect(records[0].ai.usage.inputTokens).toBe(12);
  });

  it('does not end on recoverable step failure or proxied child interaction', async () => {
    const { logger, records } = memoryLogger();
    const session = eveSession();
    const hook = blypHook({ logger });
    await session.send(hook, 'turn.started', coordinates);
    await session.send(hook, 'step.failed', { ...coordinates, code: 'RETRY', message: 'try again' });
    await session.send(hook, 'input.requested', { ...coordinates, turnId: 'child-turn', requests: [] });
    await session.send(hook, 'turn.waiting', { ...coordinates, on: 'input' });
    expect(records).toHaveLength(0);
    await session.send(hook, 'turn.completed', coordinates);
    expect(records[0].ai.metadata).toMatchObject({ outcome: 'completed', failedSteps: 1, turnId: 'turn_0' });
  });

  it('finalizes outstanding turns on session termination and survives resolver/callback/logger errors', async () => {
    const warning = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { logger, records } = memoryLogger();
      const hook = blypHook({ logger, resolveTurn() { throw new Error('resolver'); }, hooks: { onStart() { throw new Error('callback'); } } });
      const session = eveSession();
      await session.send(hook, 'turn.started', coordinates);
      await session.send(hook, 'session.completed', {});
      await session.send(hook, 'session.completed', {});
      expect(records).toHaveLength(1);
      expect(records[0].ai.metadata).toMatchObject({ outcome: 'incomplete', incompleteEnd: true });
      const broken = blypHook({ logger: { createStructuredLog() { throw new Error('logger'); } } as never });
      const other = eveSession('broken');
      await other.send(broken, 'turn.started', coordinates);
      await other.send(broken, 'turn.completed', coordinates);
      expect(warning).toHaveBeenCalled();
    } finally { warning.mockRestore(); }
  });

  it('preserves callback capture restrictions across reconstruction and handles zero detail limits', async () => {
    const { logger, records } = memoryLogger();
    const session = eveSession();
    const seen: string[] = [];
    const options = { logger, capture: { output: true, streamEvents: true }, limits: { maxEvents: 0, maxToolCalls: 0, maxContentBytes: 0 },
      hooks: {
        onStart(ctx: import('../src/ai/shared').BlypSDKContext) { ctx.disableCapture('output'); },
        onEvent(event: import('../src/ai/shared').BlypTraceEvent) { seen.push(event.type); },
      },
    };
    await session.send(blypHook(options), 'turn.started', coordinates);
    session.restore(session.saved());
    const hook = blypHook(options);
    await session.send(hook, 'message.appended', { ...coordinates, messageDelta: 'PRIVATE' });
    await session.send(hook, 'message.completed', { ...coordinates, message: 'PRIVATE', finishReason: 'stop' });
    await session.send(hook, 'actions.requested', { ...coordinates, actions: [{ kind: 'tool-call', callId: 'c', toolName: 'lookup', input: {} }] });
    expect(JSON.stringify(session.saved())).not.toContain('PRIVATE');
    await session.send(hook, 'turn.completed', coordinates);
    expect(records[0].ai.output).toBeUndefined();
    expect(records[0].ai.tools).toBeUndefined();
    expect(records[0].events).toEqual([]);
    expect(seen).toContain('ai.finish');
    expect(seen).toContain('ai.first_chunk');
  });

  it('preserves null structured output and does not double count the same adjacent event', async () => {
    const { logger, records } = memoryLogger();
    const hook = blypHook({ logger, capture: { output: true } });
    const session = eveSession();
    await session.send(hook, 'turn.started', coordinates);
    await session.send(hook, 'message.completed', { ...coordinates, message: 'narration', finishReason: 'stop' });
    await session.send(hook, 'result.completed', { ...coordinates, result: null });
    for (let i = 0; i < 2; i++) await session.send(hook, 'step.completed', { ...coordinates, finishReason: 'stop', usage: { inputTokens: 2 } }, '2026-10-18T10:00:00Z', 'same-event');
    await session.send(hook, 'turn.completed', coordinates);
    expect(records[0].ai.output).toBeNull();
    expect(records[0].ai.usage.inputTokens).toBe(2);
  });
});
