import type { ConnectorBatchDispatchTarget } from '../../connectors/delivery/types';
import type { SeverityNumber } from '@opentelemetry/api-logs';
import type {
  BlypConnectorsConfig,
  ResolvedOTLPConnectorConfig,
} from '../core/config';
import type { LogRecord } from '../core/file-logger';
import type { BlypLogger } from '../core/logger';
import type { ConnectorMode } from './mode';
import type { StructuredLog } from '../core/structured-log';
import type { ConnectorFlushResult, FlushOptions } from '../../connectors/flush';

export interface OTLPLoggerConfig {
  name: string;
  connectors?: BlypConnectorsConfig;
}

export interface OTLPLogger extends BlypLogger {}

/** A one-record logger that releases its owned sender after emit. */
export interface StructuredOTLPLog<TFields extends Record<string, unknown> = Record<string, unknown>> extends StructuredLog<TFields> {
  set<TNextFields extends Record<string, unknown>>(fields: TNextFields): StructuredOTLPLog<TFields & TNextFields>;
  debug(message: unknown, ...args: unknown[]): this;
  info(message: unknown, ...args: unknown[]): this;
  warn(message: unknown, ...args: unknown[]): this;
  warning(message: unknown, ...args: unknown[]): this;
  error(message: unknown, ...args: unknown[]): this;
  success(message: unknown, ...args: unknown[]): this;
  critical(message: unknown, ...args: unknown[]): this;
  table(message: string, data?: unknown): this;
  flush(options?: FlushOptions): Promise<ConnectorFlushResult>;
  shutdown(options?: FlushOptions): Promise<ConnectorFlushResult>;
}

export type OTLPLogSource = 'server' | 'client';

export interface OTLPTransport {
  emit: (payload: OTLPNormalizedRecord) => void | Promise<void>;
  flush?: () => Promise<void>;
  shutdown?: () => Promise<void>;
}

export interface OTLPSendOptions {
  source?: OTLPLogSource;
  warnIfUnavailable?: boolean;
}

export interface OTLPNormalizedRecord {
  timestamp?: string;
  spanContext?: { traceId: string; spanId: string; traceFlags: number };
  body: string;
  severityText: string;
  severityNumber: SeverityNumber;
  attributes: Record<string, unknown>;
  resourceAttributes: {
    'service.name': string;
    [key: string]: unknown;
  };
}

export interface OTLPSender extends ConnectorBatchDispatchTarget {
  readonly name: string;
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly mode: ConnectorMode;
  readonly serviceName: string;
  readonly endpoint?: string;
  readonly status: 'enabled' | 'missing';
  send: (record: LogRecord, options?: OTLPSendOptions) => void;
  flush: () => Promise<void>;
  shutdown?: () => Promise<void>;
}

export interface OTLPRegistry {
  get: (name: string) => OTLPSender;
  getAutoForwardTargets: () => OTLPSender[];
  send: (name: string, record: LogRecord, options?: OTLPSendOptions) => void;
  flush: () => Promise<void>;
  shutdown?: () => Promise<void>;
}

export interface OTLPTestHooks {
  createTransport?: (
    config: ResolvedOTLPConnectorConfig
  ) => OTLPTransport;
}
