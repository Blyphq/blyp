import type { Writable } from 'node:stream';
import { handleWriteFailure } from './console-output';

/**
 * Run once per worker pipe in the parent. Keep incomplete lines local to the
 * pipe that produced them and wait for each write before reading more.
 * The parent must be the only process writing to the destination.
 */
export async function forwardWorkerLogs(
  source: AsyncIterable<Uint8Array>,
  destination: Writable = process.stdout
): Promise<void> {
  const fragments: Buffer[] = [];
  for await (const bytes of source) {
    if (!bytes.length) continue;
    const end = bytes.lastIndexOf(10) + 1;
    if (!end) {
      fragments.push(Buffer.from(bytes));
      continue;
    }

    const lines = bytes.subarray(0, end);
    const complete = fragments.length ? Buffer.concat([...fragments, lines]) : lines;
    fragments.length = 0;
    if (end < bytes.length) fragments.push(Buffer.from(bytes.subarray(end)));
    await new Promise<void>((resolve, reject) => {
      destination.write(complete, error => {
        if (!error) return resolve();
        handleWriteFailure(destination);
        reject(error);
      });
    });
  }
  if (fragments.length) throw new Error('Worker output ended with an incomplete log line');
}
