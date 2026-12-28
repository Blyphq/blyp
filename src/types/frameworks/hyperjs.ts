import type { BlypLogger } from '../../core/logger';
import type { ClientLogIngestionConfig, ServerLoggerConfig } from './shared';

export interface HyperLoggerContext {
  blypLog: BlypLogger;
  blypTraceId: string;
  blypStartTime: number;
}

interface HyperRequest {
  req: Request;
  ctx: object;
  route?: { path: string; method: string };
}

export interface HyperLogContext extends HyperRequest {
  res?: Response;
  error?: unknown;
}

export type HyperLoggerConfig = ServerLoggerConfig<HyperLogContext>;
export type HyperClientLogIngestionConfig = ClientLogIngestionConfig<HyperLogContext>;

// Hyper copies its sources into the application. Keep the plugin compatible
// with the application's own Route and AppContext types, regardless of alias.
export interface HyperLoggerPlugin {
  name: string;
  reportsErrors: boolean;
  transformRoute<Input extends { ctx: object }, Output, Route>(
    route: Route & { handler: (input: Input) => Output }
  ): Route & { handler: (input: Input) => Output };
  request: {
    before(args: HyperRequest): void | Promise<void>;
    onError(args: HyperRequest & { error: unknown }): void;
    onNotFound(args: { req: Request }): Promise<Response | undefined> | undefined;
    onResponse(args: { req: Request; res: Response }): Promise<void>;
  };
  dispose(): Promise<void>;
}

export type { HttpRequestLog } from './shared';
