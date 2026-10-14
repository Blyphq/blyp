export { defineConfig } from './core/define-config';
export type {
  BlypConfig,
  BlypConnectorsConfig,
  BlypUserConfig,
  OTLPConnectorConfig,
  NewRelicConnectorConfig,
  RedactionConfig,
} from './types/core/config';

export type { NewRelicRegion, NewRelicAttributes, NewRelicLogOptions, NewRelicTelemetryOptions } from './types/core/config';

export { newRelicConfigFromEnv } from './connectors/newrelic/config';
