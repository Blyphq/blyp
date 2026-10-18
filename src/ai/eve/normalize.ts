import type { HookContext } from 'eve/hooks';
import { getRedactionConfig } from '../../core/logger';
import { sanitizeLogValue } from '../../shared/redaction';
import { omitPaths, truncateValue } from '../shared/redaction';
import type { BlypLogger } from '../../core/logger';
import type { EveTurnIdentity } from './types';

export function turnIdentity(ctx: HookContext, turnId: string): EveTurnIdentity {
  const parent = ctx.session.parent;
  return {
    sessionId: ctx.session.id,
    turnId,
    agentName: ctx.agent.name,
    ...(ctx.channel.kind ? { channelKind: ctx.channel.kind } : {}),
    ...(parent ? {
      parentSessionId: parent.sessionId,
      parentTurnId: parent.turn.id,
      parentCallId: parent.callId,
      rootSessionId: parent.rootSessionId,
    } : {}),
  };
}

// These fields must never become part of the connector's durable capture,
// even if a caller turns off the logger's normal secret redaction.
const forbidden = new Set(['auth', 'authorization', 'continuationtoken', 'usercode']);
function stripCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCredentials);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !forbidden.has(key.toLowerCase().replace(/[_-]/g, '')))
      .map(([key, entry]) => [key, stripCredentials(entry)]));
  }
  return value;
}

export function sanitizeEveValue(value: unknown, logger: BlypLogger, paths: string[] = []): unknown {
  const safe = stripCredentials(sanitizeLogValue(value, getRedactionConfig(logger)));
  return safe && typeof safe === 'object'
    ? omitPaths(safe as Record<string, unknown>, paths)
    : safe;
}

/** Unlike truncateValue's preview marker, this always fits even a zero-byte budget. */
export function boundedValue(value: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  const bytes = (input: unknown) => Buffer.byteLength(JSON.stringify(input) ?? '');
  if (bytes(value) <= maxBytes) return { value, truncated: false };
  const result = truncateValue(value, maxBytes);
  if (bytes(result.value) <= maxBytes) return result;
  return { value: undefined, truncated: true };
}

export function eventTime(at: string): string {
  return Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString();
}

export function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
