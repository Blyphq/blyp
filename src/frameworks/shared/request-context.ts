import { AsyncLocalStorage } from 'async_hooks';
import type { BlypLogger } from '../../core/logger';
import type {
  AuthLogContext,
  BlypRequestContextStore,
} from '../../types/frameworks/request-context';

export type {
  AuthLogContext,
  BlypRequestContextStore,
} from '../../types/frameworks/request-context';

// The root package and framework subpaths are built as independent bundles.
// They need the same store for root helpers to see the active request.
const storageKey = Symbol.for('blyp.request-context.v1');
const root = globalThis as typeof globalThis & {
  [storageKey]?: AsyncLocalStorage<BlypRequestContextStore>;
};
const requestContextStorage = root[storageKey] ??= new AsyncLocalStorage<BlypRequestContextStore>();

function createStore(): BlypRequestContextStore {
  return {
    requestScopedLoggerActive: true,
    structuredCollectorActive: false,
    structuredLogEmitted: false,
    mixedLoggerWarningShown: false,
  };
}

export function runWithRequestContext<T>(callback: () => T): T {
  return requestContextStorage.run(createStore(), callback);
}

export function enterRequestContext(): BlypRequestContextStore {
  const store = createStore();
  requestContextStorage.enterWith(store);
  return store;
}

export function getRequestContextStore(): BlypRequestContextStore | undefined {
  return requestContextStorage.getStore();
}

export function setActiveRequestLogger(logger: BlypLogger): void {
  const store = getRequestContextStore();
  if (store) {
    store.activeLogger = logger;
  }
}

export function getActiveRequestLogger(): BlypLogger | undefined {
  return getRequestContextStore()?.activeLogger;
}

export function setActiveRequestTraceId(traceId: string | undefined): void {
  const store = getRequestContextStore();
  if (store) {
    store.traceId = traceId;
  }
}

export function getActiveRequestTraceId(): string | undefined {
  return getRequestContextStore()?.traceId;
}

export function setActiveRequestAuthContext(auth: AuthLogContext | null): void {
  const store = getRequestContextStore();
  if (store) {
    store.auth = auth;
    store.authResolved = true;
  }
}

export function markRequestAuthResolved(): void {
  const store = getRequestContextStore();
  if (store) {
    store.authResolved = true;
  }
}

export function hasResolvedRequestAuth(): boolean {
  return getRequestContextStore()?.authResolved === true;
}

export function getActiveRequestAuthContext(): AuthLogContext | null | undefined {
  return getRequestContextStore()?.auth;
}

export function markStructuredCollectorActive(): void {
  const store = getRequestContextStore();
  if (store) {
    store.structuredCollectorActive = true;
  }
}

export function markStructuredLogEmitted(): void {
  const store = getRequestContextStore();
  if (store) {
    store.structuredLogEmitted = true;
  }
}

export function hasStructuredLogBeenEmitted(): boolean {
  return getRequestContextStore()?.structuredLogEmitted === true;
}

export function shouldDropRootLogWrite(): boolean {
  const store = getRequestContextStore();
  if (!store || !store.requestScopedLoggerActive || !store.structuredCollectorActive) {
    return false;
  }

  if (!store.mixedLoggerWarningShown) {
    store.mixedLoggerWarningShown = true;
    console.warn(
      '[Blyp] Warning: Mixed logger usage detected for this request. ' +
      'The root logger call was ignored because a request-scoped structured logger is active.'
    );
  }

  return true;
}
