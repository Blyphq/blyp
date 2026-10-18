import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HookContext, HookDefinition, HookEvent } from 'eve/hooks';
import type { BlypLogger } from '../../src/core/logger';

// Test-only access to Eve's pinned execution container. Production imports
// exclusively use eve/hooks and eve/context.
const eveRoot = path.dirname(require.resolve('eve/package.json'));
const runtime = await import(pathToFileURL(path.join(eveRoot, 'dist/src/context/container.js')).href);
const keys = await import(pathToFileURL(path.join(eveRoot, 'dist/src/context/key.js')).href);

export function memoryLogger() {
  const records: any[] = [];
  const logger = {
    createStructuredLog(id: string, fields: Record<string, unknown>) {
      return { emit(extra: Record<string, unknown>) { records.push(structuredClone({ id, ...fields, ...extra })); } };
    },
  } as unknown as BlypLogger;
  return { logger, records };
}

export function eveSession(id = 'session-1', parent?: HookContext['session']['parent']) {
  let container = new runtime.ContextContainer();
  let counter = 0;
  const context = {
    session: { id, turn: { id: 'turn_0', sequence: 0 }, auth: { current: null, initiator: null }, ...(parent ? { parent } : {}) },
    agent: { name: 'support' }, channel: { kind: 'web', continuationToken: 'never-persist-this' },
    cancel() { throw new Error('Observability must not cancel turns'); },
    async getSandbox() { throw new Error('Observability must not open sandboxes'); },
  } as HookContext;
  return {
    context,
    async send(hook: HookDefinition, type: HookEvent['type'], data: unknown = {}, at = '2026-10-18T10:00:00.000Z', eventId?: string) {
      const event = { type, data, meta: { id: eventId ?? `evt_${++counter}`, at } } as HookEvent;
      await runtime.contextStorage.run(container, () => hook.events?.['*']?.(event, context));
    },
    saved() {
      return JSON.parse(JSON.stringify(Array.from(container.entries(), ([key, value]: any) => [key.name, value])));
    },
    restore(saved: Array<[string, unknown]>) {
      container = new runtime.ContextContainer();
      for (const [name, value] of saved) container.set(new keys.ContextKey(name), value);
    },
  };
}
