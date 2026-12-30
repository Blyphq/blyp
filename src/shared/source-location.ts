export interface LogSource {
  file: string;
  line: number;
  function?: string;
  column?: number;
}

// V8 and Bun use "at fn (file:line:column)" or "at file:line:column".
// Only keep code locations, never URL credentials, query strings or machine roots.
export function stackLocations(stack?: string, firstOnly = false): LogSource[] {
  if (typeof stack !== 'string') return [];
  const locations: LogSource[] = [];
  for (const frame of stack.split('\n').slice(1, 32)) {
    const match = /^\s*at (?:async )?(?:(.*?) \()?([^()]+?):(\d+):(\d+)\)?$/.exec(frame);
    if (!match) continue;
    let file = match[2]!.replace(/\\/g, '/').replace(/^file:\/\//, '');
    if (/^(?:node:|bun:|cloudflare:|native|<)|node_modules\/|[?#]|:\/\//.test(file)) continue;
    if (/^(?:[A-Za-z]:)?\//.test(file) && typeof process !== 'undefined' && typeof process.cwd === 'function') {
      const root = process.cwd().replace(/\\/g, '/');
      if (file.startsWith(root + '/')) file = file.slice(root.length + 1);
    }
    if (/\/(?:sdk|blyp)\/dist\/(?:index|standalone)\.(?:m?js)$/.test(file)) continue;
    if (/^(?:[A-Za-z]:)?\//.test(file)) file = file.split('/').pop()!;
    if (/^src\/(?:core\/(?:log-record|logger|structured-log)|frameworks\/standalone\/logger)\.ts$/.test(file)) continue;
    const name = match[1]?.replace(/^Object\./, '');
    locations.push({ file, line: Number(match[3]), column: Number(match[4]), ...(name && name !== '<anonymous>' ? { function: name } : {}) });
    if (firstOnly) break;
  }
  return locations;
}

export function captureLogSource(boundary: Function = captureLogSource): LogSource | undefined {
  const error = new Error();
  if (typeof Error.captureStackTrace === 'function') {
    Error.captureStackTrace(error, boundary);
    return stackLocations(error.stack, true)[0];
  }
  return stackLocations(error.stack).find(frame => !frame.file.endsWith('source-location.ts'));
}
