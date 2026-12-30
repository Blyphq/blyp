import type { Writable } from 'node:stream';

// A failed write calls its callback and then emits an error. When the caller
// has no listener, handle that follow-up event for this turn only.
export function handleWriteFailure(stream: Writable) {
  if (stream.listenerCount('error')) return;
  const handled = () => {};
  stream.once('error', handled);
  setImmediate(() => stream.removeListener('error', handled));
}

// Bun can report writableLength === 0 and acknowledge an empty write while
// earlier pipe writes are still pending. Track callbacks on the actual lines.
// A flush closes one group, so later requests cannot starve an earlier flush.
function writeGroup() {
  let pending = 0;
  let failure: Error | undefined;
  let complete: (() => void) | undefined;
  function written(error?: Error | null) {
    if (error) {
      failure ??= error;
      handleWriteFailure(process.stdout);
    }
    if (--pending === 0) complete?.();
  }
  return {
    write(line: string) {
      pending++;
      try {
        process.stdout.write(line, written);
      } catch (error) {
        written(error instanceof Error ? error : new Error(String(error)));
      }
    },
    get idle() { return !pending && !failure; },
    async drain() {
      if (pending) await new Promise<void>(resolve => { complete = resolve; });
      if (failure) throw failure;
    },
  };
}

export function createConsoleOutput() {
  let group = writeGroup();
  let draining: Promise<void> | undefined;
  return {
    write(line: string) { group.write(line); },
    flush() {
      if (group.idle) return draining;
      const previous = draining;
      const current = group.drain();
      group = writeGroup();
      const done = Promise.allSettled([previous, current]).then(results => {
        if (draining === done) draining = undefined;
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      });
      draining = done;
      return done;
    },
  };
}
