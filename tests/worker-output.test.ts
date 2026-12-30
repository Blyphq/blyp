import { describe, expect, it } from 'bun:test';
import { Writable } from 'node:stream';
import { forwardWorkerLogs } from '../src/frameworks/standalone';

describe('worker log forwarding', () => {
  it('reassembles split UTF-8 lines from separate worker pipes and rejects truncated output', async () => {
    const lines: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        setImmediate(callback);
      },
    });
    async function* source(id: number) {
      const msg = Buffer.from(JSON.stringify({ id, text: 'λ' }) + '\n');
      yield msg.subarray(0, msg.length - 4);
      await Bun.sleep(1);
      yield msg.subarray(msg.length - 4);
    }
    await Promise.all([1, 2, 3].map((id) => forwardWorkerLogs(source(id), output)));
    expect(lines.map((line) => JSON.parse(line).text)).toEqual(['λ', 'λ', 'λ']);
    async function* truncated() {
      yield Buffer.from('partial');
    }
    await expect(forwardWorkerLogs(truncated(), output)).rejects.toThrow('incomplete');
  });

  it('rejects a failed worker destination without an unhandled stream error', async () => {
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('pipe failed'));
      },
    });
    async function* lines() {
      yield Buffer.from('record\n');
    }
    await expect(forwardWorkerLogs(lines(), sink)).rejects.toThrow('pipe failed');
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
});
