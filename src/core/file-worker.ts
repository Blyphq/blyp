import { parentPort, workerData } from 'node:worker_threads';
import { createFileLogger, type LogRecord } from './file-logger';

const port = parentPort!;
const writer = createFileLogger(workerData);
port.on('message', async ({ id, records, close }: { id: number; records: LogRecord[]; close: boolean }) => {
  try {
    for (const record of records) writer.write(record);
    if (close) await writer.shutdown();
    else await writer.flush();
    port.postMessage({ id });
  } catch (error) {
    port.postMessage({ id, error: String(error) });
  }
});
