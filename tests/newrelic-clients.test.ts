import { createClientLogger } from '../src/frameworks/client';
import type { ClientLogEvent } from '../src/types/shared/client-log';
import { describe, expect, it, mock } from 'bun:test';
import { attachNewRelicBrowser, createNewRelicBrowserLogger, initializeNewRelicBrowser } from '../src/connectors/newrelic/browser';
import { attachNewRelicMobile, createNewRelicMobileLogger, initializeNewRelicMobile } from '../src/connectors/newrelic/mobile';

describe('Native New Relic client bridges', () => {
  it('imports safely during SSR and requires explicit client initialization', async () => {
    await expect(initializeNewRelicBrowser({ info: { licenseKey: 'browser', applicationID: '123' } })).rejects.toThrow('client mount');
  });
  it('routes redacted browser logs once, forwards errors/events/identity, and reports lifecycle support honestly', () => {
    const log = mock(() => {}); const error = mock(() => {}); const event = mock(() => {}); const user = mock(() => {});
    const agent = { log, noticeError: error, recordCustomEvent: event, setUserId: user };
    const bridge = attachNewRelicBrowser(agent); const logger = createNewRelicBrowserLogger({ bridge });
    logger.child({ tenant: 'one' }).info('hello', { password: 'secret' });
    expect(log).toHaveBeenCalledTimes(1); expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
    bridge.noticeError(new Error('oops')); bridge.recordEvent('Checkout', { orderId: '1' }); bridge.setUserId('user'); bridge.setUserId(null);
    expect(error).toHaveBeenCalledTimes(1); expect(event).toHaveBeenCalledTimes(1); expect(user).toHaveBeenCalledTimes(2);
    expect(bridge.flush()).toEqual({ status: 'unsupported', reason: 'agent-managed' });
    expect(() => bridge.breadcrumb('hello')).toThrow('does not support');
    expect(() => bridge.recordEvent('Checkout', { timestamp: 1 })).toThrow('Reserved');
  });
  it('requires explicit both routing and never sends native logs for backend-only routing', () => {
    const native = mock(() => {}); const backendInfo = mock(() => {});
    const bridge = attachNewRelicBrowser({ log: native });
    const backend = { info: backendInfo, child() { return this; } } as any;
    createNewRelicBrowserLogger({ bridge, backend, delivery: 'backend' }).info('backend');
    expect(native).not.toHaveBeenCalled(); expect(backendInfo).toHaveBeenCalledTimes(1);
    createNewRelicBrowserLogger({ bridge, backend, delivery: 'both' }).info('both');
    expect(native).toHaveBeenCalledTimes(1); expect(backendInfo).toHaveBeenCalledTimes(2);
  });
  it('forwards sanitized browser attribute values and preserves null removal', () => {
    const calls: [string, string | number | boolean | null][] = [];
    const bridge = attachNewRelicBrowser({ setCustomAttribute(name, value) { calls.push([name, value]); } });
    bridge.setAttribute('password', 'secret');
    bridge.setAttribute('authorizationText', 'Bearer ' + 'x'.repeat(30));
    bridge.setAttribute('description', 'y'.repeat(5000));
    bridge.setAttribute('password', null);
    expect(calls[0]).toEqual(['password', '[REDACTED]']);
    expect(calls[1]![1]).not.toContain('x'.repeat(30));
    expect(String(calls[2]![1])).toHaveLength(4095);
    expect(calls[3]).toEqual(['password', null]);
  });
  it('preserves redacted configured and child attributes in native and backend deliveries', async () => {
    const originals = ['navigator', 'location'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'test' } });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://example.test/') });
    try {
    const events: ClientLogEvent[] = [];
    const native: Record<string, unknown>[] = [];
    const backend = createClientLogger({ localConsole: false, transport: async event => {
      events.push(event); return { outcome: 'success', transport: 'fetch' };
    } });
    const bridge = attachNewRelicBrowser({ log(_message, options) { native.push(options.customAttributes); } });
    const log = createNewRelicBrowserLogger({ bridge, backend, delivery: 'both', attributes: { tenant: 'configured', password: 'secret' } });
    log.info('parent'); log.child({ tenant: 'child', operation: 'checkout' }).info('child');
    await new Promise<void>(resolve => setTimeout(resolve, 20));
    expect(events).toHaveLength(2);
    expect(native[0]).toMatchObject({ tenant: 'configured', password: '[REDACTED]' });
    expect(events[0]!.bindings).toMatchObject({ tenant: 'configured', password: '[REDACTED]' });
    expect(native[1]).toMatchObject({ tenant: 'child', operation: 'checkout' });
    expect(events[1]!.bindings).toMatchObject({ tenant: 'child', operation: 'checkout' });
    } finally { for (const [name, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); } }
  });
  it('initializes browser SDK once with replay disabled and rejects credential changes', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    try {
      const configurations: any[] = [];
      class Agent { constructor(config: unknown) { configurations.push(config); } }
      const config = { info: { licenseKey: 'browser', applicationID: '123' }, loadAgent: async () => Agent };
      const [first, second] = await Promise.all([initializeNewRelicBrowser(config), initializeNewRelicBrowser(config)]);
      expect(first).toBe(second); expect(configurations).toHaveLength(1); expect(configurations[0].init.session_replay.enabled).toBe(false);
      await expect(initializeNewRelicBrowser({ ...config, info: { ...config.info, applicationID: '456' } })).rejects.toThrow('different credentials');
    } finally { if (previous) Object.defineProperty(globalThis, 'window', previous); else Reflect.deleteProperty(globalThis, 'window'); }
  });
  it('handles mobile native module failure, initializes the platform token once, and forwards native APIs', async () => {
    const config = { platform: 'android' as const, androidAppToken: 'android-token', iosAppToken: 'ios-token' };
    await expect(initializeNewRelicMobile({ ...config, loadAgent: async () => { throw new Error('native missing'); } })).rejects.toThrow('rebuild');
    const start = mock((_token: string, _config: Record<string, unknown>) => {}); const log = mock(() => {}); const error = mock(async () => {}); const breadcrumb = mock(() => {});
    const agent = { startAgent: start, logAttributes: log, recordError: error, recordBreadcrumb: breadcrumb };
    const [bridge, duplicate] = await Promise.all([initializeNewRelicMobile({ ...config, loadAgent: async () => agent }), initializeNewRelicMobile({ ...config, loadAgent: async () => agent })]);
    expect(bridge).toBe(duplicate); expect(start.mock.calls[0]).toEqual(['android-token', {}]);
    createNewRelicMobileLogger({ bridge }).warn('mobile', { token: 'secret' });
    await bridge.noticeError(new Error('failure')); bridge.breadcrumb('navigation');
    expect(log).toHaveBeenCalledTimes(1); expect(JSON.stringify(log.mock.calls)).not.toContain('secret'); expect(error).toHaveBeenCalledTimes(1); expect(breadcrumb).toHaveBeenCalledTimes(1);
    expect(bridge.shutdown().status).toBe('unsupported');
    await expect(initializeNewRelicMobile({ ...config, platform: 'ios' })).rejects.toThrow('different configuration');
    expect(attachNewRelicMobile(agent).getStatus().available).toBe(true);
  });
});
