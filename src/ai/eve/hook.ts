import { defineHook } from 'eve/hooks';
import type { HookContext, HookDefinition, HookEvent } from 'eve/hooks';
import {
  addTraceEvent, createSDKTraceState, finalizeSDKTrace, recordSDKUsage,
  resolveBlypProviderOptions, runHookSafely, snapshotSDKTrace, upsertSDKToolCall,
} from '../shared/trace';
import type { AIToolCallRecord, BlypTraceEvent } from '../shared/types';
import { createEveState } from './state';
import type { EveBlock, EveTurnState } from './state';
import { boundedValue, eventTime, nonnegative, sanitizeEveValue, turnIdentity } from './normalize';
import type { BlypEveOptions } from './types';

type Trace = ReturnType<typeof createSDKTraceState>;

function limit(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

function metadata(turn: EveTurnState): Record<string, unknown> {
  return {
    ...turn.identity,
    incompleteStart: turn.incompleteStart,
    incompleteEnd: false,
    stepCount: turn.stepCount,
    failedSteps: turn.failedSteps,
    waitingCount: turn.waitingCount,
    ...(turn.waitingOn ? { waitingOn: turn.waitingOn } : {}),
    ...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
    ...(turn.cacheWriteTokens !== undefined ? { cacheWriteTokens: turn.cacheWriteTokens } : {}),
    ...(turn.children.length ? { childSessions: turn.children } : {}),
  };
}

/** A hook definition to default-export from agent/hooks/blyp.ts. */
export function blypHook(options: BlypEveOptions = {}): HookDefinition {
  const durable = createEveState(options.stateKey ?? 'blyp.ai.eve.v1');

  async function observe(event: HookEvent, ctx: HookContext): Promise<void> {
    const saved = durable.get();
    if (saved.version !== 1) throw new Error('Unsupported Blyp Eve state version.');
    const sessionTerminal = event.type === 'session.failed' || event.type === 'session.completed';
    // Proxied questions carry child coordinates. They must not open a child turn
    // in the parent's accumulator or replace its still-running turn.
    const relevant = event.type.startsWith('turn.') || event.type.startsWith('step.') ||
      event.type.startsWith('message.') || event.type.startsWith('reasoning.') ||
      event.type.startsWith('action') || event.type.startsWith('task.') ||
      event.type === 'result.completed' || event.type === 'agent.started';
    if (!sessionTerminal && !relevant) return;
    const turnId = event.data && 'turnId' in event.data ? event.data.turnId : saved.turn?.identity.turnId;
    if (!turnId || turnId === saved.finalizedTurnId) return;
    if (saved.turn && saved.turn.identity.turnId !== turnId) return;

    const config = resolveBlypProviderOptions(options);
    config.capture.rawProviderPayload = false;
    config.limits.maxContentBytes = limit(config.limits.maxContentBytes, 16_384);
    config.limits.maxEvents = limit(config.limits.maxEvents, 200);
    config.limits.maxToolCalls = limit(config.limits.maxToolCalls, 50);
    const at = eventTime(event.meta.at);
    // Work on a copy: a resolver/logger failure cannot partially mutate a saved turn.
    let turn = saved.turn ? structuredClone(saved.turn) : undefined;
    let trace: Trace;
    if (!turn) {
      const identity = turnIdentity(ctx, turnId);
      let resolved: Awaited<ReturnType<NonNullable<BlypEveOptions['resolveTurn']>>>;
      try {
        resolved = await options.resolveTurn?.(Object.freeze({ ...identity }));
      } catch {
        console.warn('[Blyp] Eve turn resolver failed; using configured defaults.');
      }
      config.metadata = { ...options.metadata, ...resolved?.metadata, ...identity };
      trace = createSDKTraceState({
        provider: resolved?.provider ?? options.provider ?? 'eve',
        sdk: 'eve-sdk', method: 'agent.turn',
        model: resolved?.model ?? options.model ?? 'unknown',
        operation: resolved?.operation ?? options.operation ?? 'eve.turn',
        request: undefined, streamed: false, config,
      });
      trace.state.startedAt = at;
      turn = {
        identity, snapshot: snapshotSDKTrace(trace.state),
        modelResolved: resolved?.model !== undefined || options.model !== undefined,
        incompleteStart: event.type !== 'turn.started', stepCount: 0, failedSteps: 0,
        waitingCount: 0, messages: [], reasoning: [], children: [], tasks: [],
      };
      await addEvent(trace, { type: 'ai.start', timestamp: at });
      await runHookSafely(config.hooks.onStart, [trace.context]);
    } else {
      trace = createSDKTraceState({
        provider: turn.snapshot.provider, sdk: 'eve-sdk', method: 'agent.turn',
        model: turn.snapshot.model, request: undefined, streamed: turn.snapshot.streamed,
        config, snapshot: turn.snapshot,
      });
      // A later configuration may disable capture, but cannot recover content
      // which was never retained. A callback's disableCapture survives resumes.
      for (const field of Object.keys(trace.state.capture) as Array<keyof typeof trace.state.capture>) {
        trace.state.capture[field] &&= config.capture[field];
      }
    }
    if (event.meta.id && turn.lastEventId === event.meta.id) return;
    turn.lastEventId = event.meta.id;
    const { state, context } = trace;
    const safe = (value: unknown, paths: string[] = []) => {
      const result = boundedValue(sanitizeEveValue(value, state.logger, paths), config.limits.maxContentBytes);
      state.truncated ||= result.truncated;
      return result.value;
    };
    const retainBlock = (blocks: EveBlock[], key: string, text: string, completed: boolean) => {
      const existing = blocks.find((block) => block.key === key);
      const value = safe(completed ? text : `${existing?.text ?? ''}${text}`);
      if (typeof value !== 'string') return;
      const block = { key, text: value, completed };
      if (existing) Object.assign(existing, block);
      else if (config.limits.maxEvents > 0) {
        if (blocks.length >= config.limits.maxEvents) { blocks.shift(); state.truncated = true; }
        blocks.push(block);
      } else state.truncated = true;
    };
    const tool = (record: AIToolCallRecord) => {
      if (config.exclude.toolNames.includes(record.name)) return;
      const existing = state.toolCalls.find((entry) => entry.id === record.id);
      if (!existing && state.toolCalls.length >= config.limits.maxToolCalls) {
        state.toolCalls.shift(); state.truncated = true;
      }
      upsertSDKToolCall(state, record);
    };
    const toolEvent = async (record: AIToolCallRecord, result: boolean) => {
      if (config.exclude.toolNames.includes(record.name)) return;
      tool(record);
      await addEvent(trace, { type: result ? 'ai.tool_call.result' : 'ai.tool_call.start',
        timestamp: at, data: { toolCallId: record.id, toolName: record.name, status: record.status } });
    };

    if (event.data && 'stepIndex' in event.data) turn.stepCount = Math.max(turn.stepCount, event.data.stepIndex + 1);
    if (event.type === 'message.appended' || event.type === 'reasoning.appended' || event.type === 'action.input.appended') {
      state.streamed = true;
      if (!state.firstChunkAt) {
        state.firstChunkAt = at;
        await addEvent(trace, { type: 'ai.first_chunk', timestamp: at });
      }
    }

    switch (event.type) {
      case 'message.received':
        if (state.capture.input) {
          const input = Array.isArray(state.input) ? state.input : [];
          if (input.length >= config.limits.maxEvents) { input.shift(); state.truncated = true; }
          if (config.limits.maxEvents > 0) input.push(safe({ message: event.data.message, parts: event.data.parts }, config.exclude.requestPaths));
          state.input = input;
        }
        break;
      case 'step.started':
        // The runtime provides modelId; use it unless the user explicitly labels the turn.
        if (!turn.modelResolved) state.model = event.data.modelId;
        delete turn.waitingOn;
        break;
      case 'step.completed': {
        const usage = { ...state.usage };
        for (const [source, target] of [
          ['inputTokens', 'inputTokens'], ['outputTokens', 'outputTokens'], ['cacheReadTokens', 'cachedInputTokens'],
        ] as const) {
          const amount = event.data.usage?.[source];
          if (nonnegative(amount)) usage[target] = (usage[target] ?? 0) + amount;
        }
        delete usage.totalTokens;
        recordSDKUsage(state, usage);
        if (nonnegative(event.data.usage?.costUsd)) turn.costUsd = (turn.costUsd ?? 0) + event.data.usage.costUsd;
        if (nonnegative(event.data.usage?.cacheWriteTokens)) turn.cacheWriteTokens = (turn.cacheWriteTokens ?? 0) + event.data.usage.cacheWriteTokens;
        state.finishReason = event.data.finishReason;
        break;
      }
      case 'step.failed': turn.failedSteps += 1; break;
      case 'turn.waiting': turn.waitingCount += 1; turn.waitingOn = event.data.on; break;
      case 'message.appended': case 'message.completed':
        if (state.capture.output) retainBlock(turn.messages, `${event.data.stepIndex}:${event.data.sequence}`,
          event.type === 'message.appended' ? event.data.messageDelta : event.data.message,
          event.type === 'message.completed');
        break;
      case 'reasoning.appended': case 'reasoning.completed':
        if (state.capture.reasoning) retainBlock(turn.reasoning, `${event.data.stepIndex}:${event.data.sequence}`,
          event.type === 'reasoning.appended' ? event.data.reasoningDelta : event.data.reasoning,
          event.type === 'reasoning.completed');
        break;
      case 'result.completed':
        if (state.capture.output) turn.structuredResult = safe(event.data.result, config.exclude.responsePaths);
        break;
      case 'action.input.appended': {
        // Incomplete JSON cannot safely honor object-path exclusions. Retain
        // identity only; actions.requested supplies validated, redactable input.
        tool({ id: event.data.callId, name: event.data.toolName, status: 'started' });
        break;
      }
      case 'actions.requested':
        for (const action of event.data.actions) {
          const name = 'toolName' in action ? action.toolName : action.name;
          const previous = state.toolCalls.find((entry) => entry.id === action.callId);
          await toolEvent({ ...previous, id: action.callId, name, status: 'started', startedAt: previous?.startedAt ?? at,
            ...(state.capture.toolInputs ? { input: safe(action.input, config.exclude.requestPaths) } : {}) }, false);
        }
        break;
      case 'action.partial': case 'action.result': {
        const result = event.data.result;
        const previous = state.toolCalls.find((entry) => entry.id === result.callId);
        const name = 'toolName' in result ? result.toolName : 'name' in result ? result.name : previous?.name ?? 'unknown';
        const pending = turn.tasks.includes(result.callId);
        const completed = event.type === 'action.result' && !pending;
        const failed = event.type === 'action.result' && event.data.status !== 'completed';
        const record: AIToolCallRecord = { ...previous, id: result.callId, name,
          status: completed ? failed ? 'failed' : 'completed' : 'started',
          ...(completed ? { finishedAt: at } : {}),
          ...(state.capture.toolOutputs && !pending && 'output' in result ? { output: safe(result.output, config.exclude.responsePaths) } : {}) };
        if (completed) await toolEvent(record, true);
        else tool(record);
        break;
      }
      case 'task.started':
        if (config.exclude.toolNames.includes(event.data.name)) break;
        if (!turn.tasks.includes(event.data.callId) && turn.tasks.length < config.limits.maxToolCalls) turn.tasks.push(event.data.callId);
        await toolEvent({ id: event.data.callId, name: event.data.name, startedAt: at, status: 'started' }, false);
        break;
      case 'task.settled': {
        const previous = state.toolCalls.find((entry) => entry.id === event.data.callId);
        await toolEvent({ ...previous, id: event.data.callId, name: event.data.name ?? previous?.name ?? 'unknown',
          status: event.data.status === 'completed' ? 'completed' : 'failed', finishedAt: at,
          ...(state.capture.toolOutputs ? { output: safe(event.data.output, config.exclude.responsePaths) } : {}) }, true);
        turn.tasks = turn.tasks.filter((id) => id !== event.data.callId);
        break;
      }
      case 'agent.started':
        if (turn.children.length < config.limits.maxToolCalls) turn.children.push({
          sessionId: event.data.sessionId, callId: event.data.callId,
          ...(event.data.taskId ? { taskId: event.data.taskId } : {}),
        });
        else state.truncated = true;
        break;
    }

    // Stream records contain only allowlisted coordinates. Content remains
    // behind its own capture flag even when streamEvents is enabled.
    if (state.capture.streamEvents && (event.type.endsWith('.appended') || event.type === 'action.partial')) {
      const data: Record<string, unknown> = { kind: event.type };
      if (event.type === 'message.appended' && state.capture.output) data.delta = safe(event.data.messageDelta);
      if (event.type === 'reasoning.appended' && state.capture.reasoning) data.delta = safe(event.data.reasoningDelta);
      await addEvent(trace, { type: 'ai.chunk', timestamp: at, data });
    }

    state.metadata = { ...state.metadata, ...metadata(turn) };
    turn.snapshot = snapshotSDKTrace(state);
    sanitizeTurn(turn, trace);
    const terminal = sessionTerminal || event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'turn.cancelled';
    if (terminal) {
      const failed = event.type === 'turn.failed' || event.type === 'session.failed';
      const cancelled = event.type === 'turn.cancelled';
      state.metadata = { ...state.metadata, ...metadata(turn), outcome: failed ? 'failed' : cancelled ? 'cancelled' : sessionTerminal ? 'incomplete' : 'completed',
        ...(sessionTerminal ? { incompleteEnd: true } : {}) };
      if (cancelled) state.finishReason = 'abort';
      if (state.capture.output) state.output = turn.structuredResult !== undefined
        ? turn.structuredResult : turn.messages.filter((block) => block.completed).map((block) => block.text).join('\n');
      if (state.capture.reasoning) state.reasoning = turn.reasoning.filter((block) => block.completed).map((block) => block.text).join('\n');
      const endedAt = at;
      const startedAt = state.startedAt;
      await finalizeSDKTrace(state, context, {
        metadata: { ...metadata(turn), outcome: state.metadata.outcome, ...(sessionTerminal ? { incompleteEnd: true } : {}) },
        // Error details are never captured implicitly from runtime event payloads.
        ...(failed ? { error: { name: 'EveTurnError', code: 'code' in event.data ? event.data.code : 'SESSION_FAILED', message: 'Eve turn failed' } } : {}),
        timing: { startedAt, endedAt, durationMs: Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)),
          ...(state.firstChunkAt ? { firstChunkAt: state.firstChunkAt, msToFirstChunk: Math.max(0, Date.parse(state.firstChunkAt) - Date.parse(startedAt)) } : {}) },
      });
      durable.update(() => ({ version: 1, finalizedTurnId: turnId }));
    } else durable.update(() => ({ ...saved, turn }));
  }

  return defineHook({ events: { '*': async (event, ctx) => {
    try { await observe(event, ctx); }
    catch { console.warn('[Blyp] Failed to observe Eve event.'); }
  } } });
}

async function addEvent(trace: Trace, event: Omit<BlypTraceEvent, 'timestamp'> & { timestamp: string }): Promise<void> {
  // The shared event helper also invokes onEvent safely.
  await addTraceEvent(trace.state as never, trace.context as never, event);
}

function sanitizeTurn(turn: EveTurnState, trace: Trace): void {
  const state = trace.state;
  const { exclude, limits } = state.options;
  let budget = limits.maxContentBytes;
  const retain = (value: unknown, paths: string[] = []) => {
    if (value === undefined) return undefined;
    const result = boundedValue(sanitizeEveValue(value, state.logger, paths), budget);
    state.truncated ||= result.truncated;
    if (result.value !== undefined) budget -= Buffer.byteLength(JSON.stringify(result.value));
    return result.value;
  };
  // Preserve recent blocks first; content across the accumulator shares one budget.
  const blocks = (items: EveBlock[], enabled: boolean) => enabled
    ? items.slice().reverse().flatMap((block) => {
      const text = retain(block.text);
      return typeof text === 'string' ? [{ ...block, text }] : [];
    }).reverse() : [];
  turn.structuredResult = state.capture.output ? retain(turn.structuredResult, exclude.responsePaths) : undefined;
  turn.messages = blocks(turn.messages, state.capture.output);
  turn.reasoning = blocks(turn.reasoning, state.capture.reasoning);
  state.input = state.capture.input ? retain(state.input, exclude.requestPaths) : undefined;
  // Callbacks can mutate context, so sanitize all callback-visible fields too.
  state.request = undefined;
  state.output = undefined;
  state.reasoning = undefined;
  state.toolCalls = state.toolCalls.filter((tool) => !exclude.toolNames.includes(tool.name)).map((tool) => ({
    id: tool.id, name: tool.name, status: tool.status, startedAt: tool.startedAt, finishedAt: tool.finishedAt,
    ...(state.capture.toolInputs ? { input: retain(tool.input, exclude.requestPaths) } : {}),
    ...(state.capture.toolOutputs ? { output: retain(tool.output, exclude.responsePaths) } : {}),
  }));
  state.events = state.events.slice(0, limits.maxEvents).map((event) => ({
    type: event.type, timestamp: event.timestamp,
    ...(event.data ? { data: retain(event.data) as Record<string, unknown> | undefined } : {}),
  }));
  const custom = boundedValue(sanitizeEveValue(state.metadata, state.logger, exclude.metadataPaths), limits.maxContentBytes);
  state.truncated ||= custom.truncated;
  state.metadata = custom.value && typeof custom.value === 'object' ? custom.value as Record<string, unknown> : {};
  state.metadata = { ...state.metadata, ...metadata(turn) };
  // Keep callback capture restrictions rather than persisting executable options.
  state.capture = { ...state.capture, rawProviderPayload: false };
  turn.snapshot = snapshotSDKTrace(state);
}
