import { primitiveAttributes } from './attributes';
import { createAgentLogger, sanitizeClientMessage, sanitizedClientError, agentStatus, unsupportedAgentLifecycle, type NewRelicClientBridge, type NewRelicClientLoggerOptions } from './client-bridge';
import type { NewRelicAttributes } from '../../types/core/config';
export interface NewRelicMobileAgent {
  startAgent?: (token: string, config: Record<string, unknown>) => void | Promise<void>;
  log?: (level: string, message: string) => void;
  logAttributes?: (attributes: NewRelicAttributes) => void;
  recordError?: (error: Error, isFatal?: boolean, attributes?: NewRelicAttributes) => void | Promise<void>;
  recordCustomEvent?: (type: string, name: string, attributes?: NewRelicAttributes) => void;
  recordBreadcrumb?: (name: string, attributes?: NewRelicAttributes) => void;
  setUserId?: (id: string) => void;
  setAttribute?: (name: string, value: string | number | boolean) => void;
  removeAttribute?: (name: string) => void;
}
export interface NewRelicMobileConfig {
  platform: 'android' | 'ios';
  androidAppToken?: string;
  iosAppToken?: string;
  agentConfig?: Record<string, unknown>;
  loadAgent?: () => Promise<NewRelicMobileAgent>;
}
let initialization: { token: string; platform: string; promise: Promise<NewRelicClientBridge> } | undefined;
let active: NewRelicClientBridge | undefined;
export function attachNewRelicMobile(agent: NewRelicMobileAgent): NewRelicClientBridge {
  const method = <K extends keyof NewRelicMobileAgent>(name: K): NonNullable<NewRelicMobileAgent[K]> => {
    if (!agent[name]) throw new Error(`New Relic mobile agent does not support ${name}; update the native SDK`);
    return ((...args: unknown[]) => Reflect.apply(agent[name]!, agent, args)) as NonNullable<NewRelicMobileAgent[K]>;
  };
  const bridge: NewRelicClientBridge = {
    log(message, level, attributes) {
      const safe = { ...primitiveAttributes(attributes), message: sanitizeClientMessage(message), level: level.toUpperCase() };
      if (agent.logAttributes) agent.logAttributes(safe);
      else method('log')(level.toUpperCase(), JSON.stringify(safe));
    },
    noticeError: (error, attrs) => method('recordError')(sanitizedClientError(error), false, primitiveAttributes(attrs)),
    recordEvent: (type, attrs) => { if (!/^[A-Za-z0-9_:]{1,255}$/.test(type)) throw new TypeError('Invalid eventType'); method('recordCustomEvent')(type, type, primitiveAttributes(attrs, ['eventType', 'timestamp'])); },
    setUserId: id => method('setUserId')(id === null ? '' : sanitizeClientMessage(id)),
    setAttribute: (name, value) => { if (value === null) method('removeAttribute')(name); else { const safe = primitiveAttributes({ [name]: value }); method('setAttribute')(name, safe[name]!); } },
    breadcrumb: (name, attrs) => method('recordBreadcrumb')(sanitizeClientMessage(name), primitiveAttributes(attrs)),
    getStatus: () => agentStatus(true), flush: unsupportedAgentLifecycle, shutdown: unsupportedAgentLifecycle,
  };
  active = bridge; return bridge;
}
export async function initializeNewRelicMobile(config: NewRelicMobileConfig): Promise<NewRelicClientBridge> {
  if (!['android', 'ios'].includes(config.platform)) throw new TypeError('New Relic mobile monitoring supports Android and iOS');
  const token = (config.platform === 'android' ? config.androidAppToken : config.iosAppToken)?.trim();
  if (!token) throw new TypeError('A mobile application token is required for the selected platform');
  if (initialization) {
    if (initialization.token !== token || initialization.platform !== config.platform) throw new Error('New Relic mobile monitoring is already initialized with different configuration');
    return initialization.promise;
  }
  const promise = (async () => {
    let agent: NewRelicMobileAgent;
    try { agent = config.loadAgent ? await config.loadAgent() : (await import('newrelic-react-native-agent')).default; }
    catch { throw new Error('Install newrelic-react-native-agent and rebuild the native app, or attach an existing agent; Expo Go can use backend forwarding'); }
    if (!agent.startAgent) throw new Error('New Relic native module is unavailable; rebuild the native app');
    await agent.startAgent(token, config.agentConfig ?? {});
    return attachNewRelicMobile(agent);
  })();
  initialization = { token, platform: config.platform, promise };
  try { return await promise; } catch (error) { initialization = undefined; throw error; }
}
export function createNewRelicMobileLogger(options: NewRelicClientLoggerOptions & { agent?: NewRelicMobileAgent; bridge?: NewRelicClientBridge } = {}) {
  if (options.delivery === 'backend') {
    if (!options.backend) throw new TypeError('Backend delivery requires a Blyp client/Expo logger');
    return options.backend.child(primitiveAttributes(options.attributes));
  }
  const bridge = options.bridge ?? (options.agent ? attachNewRelicMobile(options.agent) : active);
  if (!bridge) throw new Error('Initialize or attach New Relic mobile monitoring before creating an agent logger');
  return createAgentLogger(bridge, options);
}
export type { NewRelicClientBridge, NewRelicClientLoggerOptions } from './client-bridge';
