import { ThreadedFileSink } from './threaded-file-sink';
import type { LogRecord } from '../file-logger';
import { createFileLogger, type RotatingFileLogger } from '../file-logger';
import type { BlypConfig } from '../config';
import type { BlypPrimarySink } from '../primary-sink';

export class FilePrimarySink implements BlypPrimarySink {
  readonly isAsync = true;

  readonly isReady = true;

  constructor(private readonly logger: RotatingFileLogger) {}

  write(record: LogRecord): void {
    this.logger.write(record);
  }

  flush(): Promise<void> {
    return this.logger.flush();
  }

  shutdown(): Promise<void> {
    return this.logger.shutdown();
  }
}

export function createFilePrimarySink(config: BlypConfig): BlypPrimarySink {
  if (config.file?.worker && config.file.enabled !== false) return new ThreadedFileSink(config);
  return new FilePrimarySink(createFileLogger(config));
}
