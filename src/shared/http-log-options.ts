// Carried through framework object spreads, then discarded by normalization.
// Never accept metadata from string keys in user-supplied props or headers.
export const HTTP_LOG_OPTIONS = Symbol('blyp.http.options');

export interface HttpLogOptions {
  minimal: boolean;
  sampleRate: number;
  consoleKeys: string[];
}

export function httpLogOptions(value: unknown): HttpLogOptions | undefined {
  return (value as { [HTTP_LOG_OPTIONS]?: HttpLogOptions } | undefined)?.[HTTP_LOG_OPTIONS];
}
