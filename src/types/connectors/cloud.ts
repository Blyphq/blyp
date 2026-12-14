import type { LogRecord } from '../core/file-logger';

export interface CloudGitMeta {
  provider: 'github' | 'gitlab';
  repositoryFullName: string;
  branch: string;
  commitSha?: string;
}

export interface CloudIngestEvent {
  level: 'debug' | 'info' | 'warn' | 'error' | 'critical';
  message: string;
  timestamp: string;
  traceId?: string;
  fields: Record<string, unknown>;
  stack?: string;
  source?: {
    file: string;
    line: number;
    column?: number;
    function?: string;
  };
}

export interface CloudIngestBatch {
  events: CloudIngestEvent[];
  meta: {
    sdk: string;
    sdkVersion: string;
    runtime: string;
    framework?: string;
    git: CloudGitMeta;
  };
}

export interface CloudSender {
  send(record: LogRecord): void;
  flush(): Promise<void>;
}
