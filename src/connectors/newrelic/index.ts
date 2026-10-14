import { createOtlpLogger, createStructuredOtlpLogger } from '../otlp';
import { NEW_RELIC_TARGET_NAME } from './config';
import type { BlypConnectorsConfig } from '../../types/core/config';

export type { NewRelicConnectorConfig } from '../../types/core/config';
import type { OTLPLogger } from '../../types/connectors/otlp';
import type { FlushOptions, ConnectorFlushResult } from '../flush';
export interface NewRelicLogger extends OTLPLogger {
  flush(options?: FlushOptions): Promise<ConnectorFlushResult>;
  shutdown(options?: FlushOptions): Promise<ConnectorFlushResult>;
  child(bindings: Record<string, unknown>): NewRelicLogger;
}

export interface NewRelicLoggerConfig {
  connectors?: BlypConnectorsConfig;
}

export function createNewRelicLogger(config: NewRelicLoggerConfig = {}) {
  return createOtlpLogger({ ...config, name: NEW_RELIC_TARGET_NAME }) as NewRelicLogger;
}

export function createStructuredNewRelicLogger<
  TFields extends Record<string, unknown> = Record<string, unknown>,
>(groupId: string, initial?: TFields, config: NewRelicLoggerConfig = {}) {
  return createStructuredOtlpLogger(groupId, initial, {
    ...config,
    name: NEW_RELIC_TARGET_NAME,
  });
}

export { newRelicConfigFromEnv, resolveNewRelicConnector } from './config';
export type { NewRelicRegion, NewRelicAttributes, NewRelicLogOptions, NewRelicTelemetryOptions, ResolvedNewRelicConnectorConfig } from '../../types/core/config';
