import { boundedFlush, type FlushOptions } from '../flush';
import { ConnectorDeliveryManager } from '../delivery/manager';
import { resolveConfig } from '../../core/config';
import {
  buildRecord,
  buildStructuredRecord,
  resolveStructuredWriteLevel,
  type LogMethodName,
} from '../../core/log-record';
import {
  createStructuredLog,
  type StructuredLog,
  type StructuredLogPayload,
} from '../../core/structured-log';
import {
  createOTLPRegistry,
  normalizeOTLPRecord,
} from './sender';
import type {
  OTLPLogger,
  OTLPLoggerConfig,
  OTLPSender,
  StructuredOTLPLog,
} from '../../types/connectors/otlp';

export type {
  OTLPLogger,
  OTLPLoggerConfig,
  StructuredOTLPLog,
} from '../../types/connectors/otlp';
export { normalizeOTLPRecord, createOTLPRegistry } from './sender';

function resolveSender(config: OTLPLoggerConfig = { name: '' }): OTLPSender {
  const resolved = resolveConfig({ ...(config.connectors ? { connectors: config.connectors } : {}) });
  const registry = createOTLPRegistry(resolved);
  const sender = registry.get(config.name);
  if (resolved.connectors.delivery.enabled) {
    const delivery = new ConnectorDeliveryManager(resolved.connectors.delivery);
    delivery.bindTarget(sender);
    const flush = sender.flush.bind(sender);
    const shutdown = sender.shutdown?.bind(sender);
    sender.flush = async () => { await delivery.flush(); await flush(); };
    let shutdownPromise: Promise<void> | undefined;
    sender.shutdown = () => shutdownPromise ??= (async () => {
      let failed = false;
      let failure: unknown;
      try { await sender.flush(); } catch (error) { failed = true; failure = error; }
      // A failed barrier must not leave the durable worker or transport alive.
      const teardown = await Promise.allSettled([delivery.shutdown(), Promise.resolve().then(() => shutdown?.())]);
      if (failed) throw failure;
      const rejected = teardown.find(result => result.status === 'rejected');
      if (rejected?.status === 'rejected') throw rejected.reason;
    })();
  }
  return sender;
}

function createOTLPLoggerInstance(
  sender: OTLPSender,
  bindings: Record<string, unknown> = {}
): OTLPLogger {
  const writeRecord = (
    level: LogMethodName,
    message: unknown,
    args: unknown[]
  ): void => {
    sender.send(buildRecord(level, message, args, bindings), {
      source: 'server',
      warnIfUnavailable: true,
    });
  };

  const writeStructured = (
    payload: StructuredLogPayload,
    message: string
  ): void => {
    sender.send(
      buildStructuredRecord(
        resolveStructuredWriteLevel(payload.level),
        message,
        payload,
        bindings
      ),
      {
        source: 'server',
        warnIfUnavailable: true,
      }
    );
  };

  return {
    debug: (message: unknown, ...args: unknown[]) => {
      writeRecord('debug', message, args);
    },
    info: (message: unknown, ...args: unknown[]) => {
      writeRecord('info', message, args);
    },
    error: (message: unknown, ...args: unknown[]) => {
      writeRecord('error', message, args);
    },
    warn: (message: unknown, ...args: unknown[]) => {
      writeRecord('warn', message, args);
    },
    warning: (message: unknown, ...args: unknown[]) => {
      writeRecord('warning', message, args);
    },
    success: (message: unknown, ...args: unknown[]) => {
      writeRecord('success', message, args);
    },
    critical: (message: unknown, ...args: unknown[]) => {
      writeRecord('critical', message, args);
    },
    table: (message: string, data?: unknown) => {
      writeRecord('table', message, data === undefined ? [] : [data]);
    },
    flush: options => sender.name === 'newrelic' ? boundedFlush(() => sender.flush(), options) : sender.flush(),
    shutdown: options => sender.name === 'newrelic' ? boundedFlush(() => sender.shutdown?.() ?? sender.flush(), options) : sender.shutdown?.() ?? sender.flush(),
    createStructuredLog: (
      groupId: string,
      initial?: Record<string, unknown>
    ): StructuredLog => {
      return createStructuredLog(groupId, {
        initialFields: initial,
        write: writeStructured,
      });
    },
    child: (childBindings: Record<string, unknown>) => {
      return createOTLPLoggerInstance(sender, {
        ...bindings,
        ...childBindings,
      });
    },
  };
}

export function createOtlpLogger(config: OTLPLoggerConfig = { name: '' }): OTLPLogger {
  return createOTLPLoggerInstance(resolveSender(config));
}

export function createStructuredOtlpLogger<
  TFields extends Record<string, unknown> = Record<string, unknown>,
>(
  groupId: string,
  initial?: TFields,
  config?: OTLPLoggerConfig
): StructuredOTLPLog<TFields> {
  let sender: OTLPSender | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const close = () => {
    closed = true;
    return closing ??= Promise.resolve().then(() => sender?.shutdown?.() ?? sender?.flush());
  };

  const structured = createStructuredLog(groupId, {
    initialFields: initial,
    write: (payload, message) => {
      if (closed) throw new Error('Structured OTLP logger is shut down');
      sender = resolveSender(config ?? { name: '' });
      sender.send(
        buildStructuredRecord(
          resolveStructuredWriteLevel(payload.level),
          message,
          payload,
          {}
        ),
        {
          source: 'server',
          warnIfUnavailable: true,
        }
      );
      // Structured logs emit once. Release their private queue/provider even
      // when callers retain only the emitted payload and do not await a barrier.
      void close().catch(() => console.warn('[Blyp] Structured OTLP log delivery failed'));
    },
  });
  return Object.assign(structured, {
    flush: (options?: FlushOptions) => boundedFlush(() => closing ?? sender?.flush() ?? Promise.resolve(), options),
    shutdown: (options?: FlushOptions) => boundedFlush(close, options),
  }) as StructuredOTLPLog<TFields>;
}
