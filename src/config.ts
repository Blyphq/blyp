export { defineConfig } from './core/define-config';
export type { S3StorageConfig, S3DeliveryConfig, S3Credentials, StudioS3Config } from './types/s3';
export type {
  BlypConfig,
  CloudDestinationConfig,
  BlypConnectorsConfig,
  BlypUserConfig,
  OTLPConnectorConfig,
  NewRelicConnectorConfig,
  RedactionConfig,
} from './types/core/config';

export type { NewRelicRegion, NewRelicAttributes, NewRelicLogOptions, NewRelicTelemetryOptions } from './types/core/config';

export { newRelicConfigFromEnv } from './connectors/newrelic/config';
