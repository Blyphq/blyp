import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@opentelemetry/api';
import { resolveRequestTelemetryContext } from './request-runtime';

type Api = typeof import('@opentelemetry/api');
type ContextApi = Api['context'];
interface Scope { context: Context; baseline: Context; request: boolean; explicit: boolean }
interface Bridge {
  enter(context: Context): (() => void) | undefined;
  release(): void;
}
interface SharedBridge {
  references: number;
  storage: AsyncLocalStorage<Scope>;
  originals: Pick<ContextApi, 'active' | 'with' | 'bind'>;
  operations: Pick<ContextApi, 'active' | 'with' | 'bind'>;
}
const key = Symbol.for('blyp.newrelic.request-context-bridges');
const root = globalThis as typeof globalThis & { [key]?: WeakMap<ContextApi, SharedBridge> };
const bridges = root[key] ??= new WeakMap();

/**
 * Hook-only frameworks have no downstream callback to pass to context.with().
 * Add request-local scopes to the public Context API while delegating ordinary
 * context operations to the application's existing manager. Providers and the
 * manager remain registered and are never disabled by this bridge.
 */
export function acquireRequestContextBridge(api: Api): Bridge {
  const target = api.context;
  let shared = bridges.get(target);
  if (!shared) {
    const storage = new AsyncLocalStorage<Scope>();
    const originals = { active: target.active, with: target.with, bind: target.bind };
    const explicitBinding = api.createContextKey('blyp.request.explicit-binding');
    const operations: SharedBridge['operations'] = {
      active() {
        const native = originals.active.call(target);
        // An explicitly bound event emitter must not inherit an ambient request.
        if (native.getValue(explicitBinding)) return native.deleteValue(explicitBinding);
        const scope = storage.getStore();
        if (scope?.explicit) return native === scope.baseline ? scope.context : native;
        const request = resolveRequestTelemetryContext();
        if (request && native === request.baseline) return request.context;
        return scope && native === scope.baseline ? scope.context : native;
      },
      with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(context: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A): ReturnType<F> {
        const explicit = Boolean(resolveRequestTelemetryContext() || storage.getStore()?.request);
        return storage.run({ context, baseline: originals.active.call(target), request: false, explicit },
          () => Reflect.apply(originals.with, target, [context, fn, thisArg, ...args]) as ReturnType<F>);
      },
      bind<T>(context: Context, value: T): T {
        if (typeof value !== 'function') return originals.bind.call(target, context.setValue(explicitBinding, true), value) as T;
        const fn = value as (...args: unknown[]) => unknown;
        // Binding captures an explicit context even if invoked in a different
        // request later. It must never inherit that request's ambient context.
        const explicit = true;
        const bound = function(this: unknown, ...args: unknown[]) {
          return storage.run({ context, baseline: originals.active.call(target), request: false, explicit }, () => fn.apply(this, args));
        };
        return originals.bind.call(target, context, bound) as T;
      },
    };
    shared = { references: 0, storage, originals, operations };
    target.active = operations.active;
    target.with = operations.with;
    target.bind = operations.bind;
    bridges.set(target, shared);
  }
  shared.references++;
  const current = shared;
  let released = false;
  return {
    enter(context) {
      if (released) return;
      const baseline = current.originals.active.call(target);
      const scope = current.storage.getStore();
      // Inherited scopes belong to the caller and may be shared by sibling
      // tasks. Never mutate them when binding an independent request.
      const activeScope: Scope = { context, baseline, request: true, explicit: false };
      current.storage.enterWith(activeScope);
      return () => {
        activeScope.context = baseline;
        activeScope.request = false;
        if (current.storage.getStore() === activeScope && scope) current.storage.enterWith(scope);
      };
    },
    release() {
      if (released) return;
      released = true;
      if (--current.references) return;
      // Do not overwrite an operation another integration replaced subsequently.
      if (target.active === current.operations.active) target.active = current.originals.active;
      if (target.with === current.operations.with) target.with = current.originals.with;
      if (target.bind === current.operations.bind) target.bind = current.originals.bind;
      current.storage.disable();
      bridges.delete(target);
    },
  };
}
