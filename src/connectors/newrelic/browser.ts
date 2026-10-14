import { primitiveAttributes } from './attributes';
import { createAgentLogger, sanitizeClientMessage, sanitizedClientError, agentStatus, unsupportedAgentLifecycle, type NewRelicClientBridge, type NewRelicClientLoggerOptions } from './client-bridge';
import type { NewRelicAttributes } from '../../types/core/config';

export interface NewRelicBrowserAgent {
  log?: (message: string, options: { level: string; customAttributes: NewRelicAttributes }) => void;
  noticeError?: (error: Error, attributes?: NewRelicAttributes) => void;
  recordCustomEvent?: (eventType: string, attributes?: NewRelicAttributes) => void;
  setUserId?: (id: string | null) => void;
  setCustomAttribute?: (name: string, value: string | number | boolean | null) => void;
  addPageAction?: (name: string, attributes?: NewRelicAttributes) => void;
}
export interface NewRelicBrowserConfig {
  info: { licenseKey: string; applicationID: string; beacon?: string; errorBeacon?: string; [key: string]: unknown };
  loader_config?: { accountID?: string; trustKey?: string; agentID?: string; licenseKey?: string; applicationID?: string };
  init?: { session_replay?: { enabled?: boolean; [key: string]: unknown }; [key: string]: unknown };
  /** Optional SDK factory for an application's existing loading strategy. */
  loadAgent?: () => Promise<new (options: Omit<NewRelicBrowserConfig, 'loadAgent'>) => NewRelicBrowserAgent>;
}
let initialization: { id: string; promise: Promise<NewRelicClientBridge> } | undefined;
let active: NewRelicClientBridge | undefined;
export function attachNewRelicBrowser(agent: NewRelicBrowserAgent): NewRelicClientBridge {
  const method = <K extends keyof NewRelicBrowserAgent>(name: K): NonNullable<NewRelicBrowserAgent[K]> => {
    if (!agent[name]) throw new Error(`New Relic browser agent does not support ${name}; enable the feature and update the SDK`);
    return ((...args: unknown[]) => Reflect.apply(agent[name]!, agent, args)) as NonNullable<NewRelicBrowserAgent[K]>;
  };
  const bridge: NewRelicClientBridge = {
    log: (message, level, attrs) => method('log')(sanitizeClientMessage(message), { level, customAttributes: primitiveAttributes(attrs) }),
    noticeError: (error, attrs) => method('noticeError')(sanitizedClientError(error), primitiveAttributes(attrs)),
    recordEvent: (name, attrs) => { if (!/^[A-Za-z0-9_:]{1,255}$/.test(name)) throw new TypeError('Invalid eventType'); method('recordCustomEvent')(name, primitiveAttributes(attrs, ['eventType', 'timestamp'])); },
    setUserId: id => method('setUserId')(id === null ? null : sanitizeClientMessage(id)),
    setAttribute: (name, value) => { const safe = value === null ? null : primitiveAttributes({ [name]: value })[name]!; method('setCustomAttribute')(name, safe); },
    breadcrumb: (name, attrs) => method('addPageAction')(sanitizeClientMessage(name), primitiveAttributes(attrs)),
    getStatus: () => agentStatus(true), flush: unsupportedAgentLifecycle, shutdown: unsupportedAgentLifecycle,
  };
  active = bridge; return bridge;
}
export async function initializeNewRelicBrowser(config: NewRelicBrowserConfig): Promise<NewRelicClientBridge> {
  if (typeof window === 'undefined') throw new Error('Initialize New Relic browser monitoring after client mount');
  if (!config.info?.licenseKey?.trim() || !config.info.applicationID?.trim()) throw new TypeError('Browser monitoring requires a browser key and application ID');
  const id = `${config.info.applicationID}:${config.info.licenseKey}`;
  if (initialization) {
    if (initialization.id !== id) throw new Error('New Relic browser monitoring is already initialized with different credentials');
    return initialization.promise;
  }
  const promise = (async () => {
    let Constructor: new (options: Omit<NewRelicBrowserConfig, 'loadAgent'>) => NewRelicBrowserAgent;
    try {
      Constructor = config.loadAgent ? await config.loadAgent() : (await import('@newrelic/browser-agent/loaders/browser-agent')).BrowserAgent as unknown as typeof Constructor;
    } catch { throw new Error('Install @newrelic/browser-agent to initialize browser monitoring, or attach an existing agent'); }
    const { loadAgent: _load, ...settings } = config;
    return attachNewRelicBrowser(new Constructor({ ...settings, init: { ...config.init, session_replay: { enabled: false, ...config.init?.session_replay } } }));
  })();
  initialization = { id, promise };
  try { return await promise; } catch (error) { initialization = undefined; throw error; }
}
export function createNewRelicBrowserLogger(options: NewRelicClientLoggerOptions & { agent?: NewRelicBrowserAgent; bridge?: NewRelicClientBridge } = {}) {
  if (options.delivery === 'backend') {
    if (!options.backend) throw new TypeError('Backend delivery requires a Blyp client/Expo logger');
    return options.backend.child(primitiveAttributes(options.attributes));
  }
  const bridge = options.bridge ?? (options.agent ? attachNewRelicBrowser(options.agent) : active);
  if (!bridge) throw new Error('Initialize or attach New Relic browser monitoring before creating an agent logger');
  return createAgentLogger(bridge, options);
}
export type { NewRelicClientBridge, NewRelicClientLoggerOptions } from './client-bridge';
