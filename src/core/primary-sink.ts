import { createCloudSender } from '../connectors/cloud/sender';
import { createWarnOnceLogger } from '../shared/once';
import type { BlypConfig } from './config';
import type { LogRecord } from './file-logger';
import type { ResolvedDatabaseLoggerConfig } from '../types/database';
import { createFilePrimarySink } from './sinks/file-primary-sink';
import { DatabasePrimarySink } from './sinks/database-primary-sink';
import { loadOptionalModule } from './optional-module';

export interface BlypPrimarySink {
  write(record: LogRecord): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  readonly isAsync: boolean;
  readonly isReady: boolean;
}

class NoopPrimarySink implements BlypPrimarySink {
  readonly isAsync = false;

  readonly isReady = false;

  write(_record: LogRecord): void {}

  async flush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}

const warnOnce = createWarnOnceLogger(new Set<string>());

export function createPrimarySink(config: BlypConfig): BlypPrimarySink {
  if (config.destination === 'cloud') {
    const sender = createCloudSender(config);
    return { isAsync: true, isReady: true, write: sender.send, flush: sender.flush, shutdown: sender.flush };
  }
  if (config.destination === 's3') {
    const module = loadOptionalModule<{ createS3PrimarySink: (config: NonNullable<BlypConfig['s3']>) => BlypPrimarySink }>(
      's3', ['@aws-sdk/client-s3'], '@blyp/core/s3', '../s3/index.ts'
    );
    return module.createS3PrimarySink(config.s3!);
  }
  if (config.destination === 'none') {
    return new NoopPrimarySink();
  }

  if (config.destination !== 'database') {
    return createFilePrimarySink(config);
  }

  const databaseConfig = config.database as ResolvedDatabaseLoggerConfig | undefined;
  if (!databaseConfig?.ready) {
    warnOnce(
      'database-sink-disabled',
      '[Blyp] Warning: Database destination is configured but not ready. Falling back to a no-op primary sink.'
    );
    return new NoopPrimarySink();
  }

  return new DatabasePrimarySink(databaseConfig);
}
