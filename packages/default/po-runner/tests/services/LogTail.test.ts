import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createLineFramer, createMuxTail } from '../../src/services/logTail';
import { createTestRunnerPlatform } from '../helpers/platform';

const utf8 = new TextEncoder();

describe('log line framing', () => {
  it('preserves UTF-8 across one-byte chunks and waits for the LF byte before advancing', () => {
    const bytes = utf8.encode('a€😀\n終');
    const framer = createLineFramer(0);
    const parts = Array.from(bytes, (byte, index) => framer.push(Uint8Array.of(byte), index, false));
    expect(parts.slice(0, 8).every(({ offset }) => offset === 0)).toBe(true);
    expect(parts[8]).toEqual({ lines: ['a€😀'], offset: 9 });
    expect(parts.at(-1)).toEqual({ lines: [], offset: 9 });
    expect(framer.push(new Uint8Array(), bytes.length, true)).toEqual({ lines: ['終'], offset: bytes.length });
  });

  it('drops the remainder of oversized lines without splitting a code point or skipping the next line', () => {
    const framer = createLineFramer(0, 4);
    expect(framer.push(utf8.encode('abc€ and more'), 0, false)).toEqual({ lines: [], offset: 0 });
    expect(framer.push(utf8.encode('\nok\n'), 15, false)).toEqual({
      lines: ['abc', 'ok'],
      offset: 19,
      truncated: true,
    });
  });
});

it('reads only changed mux tails and resets on rotation, truncation and removal', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-tail-'));
  const file = path.join(root, 'run.log');
  const read = createMuxTail(file, 5, 'tmux', createTestRunnerPlatform());
  const open = vi.spyOn(fs, 'open');
  try {
    const bytes = Buffer.from('abc😀');
    await fs.writeFile(file, bytes.subarray(0, 5));
    expect(await read()).toBe(bytes.subarray(0, 5).toString());
    expect(await read()).toBe(bytes.subarray(0, 5).toString());
    expect(open).toHaveBeenCalledOnce();
    await fs.appendFile(file, bytes.subarray(5));
    expect(await read()).toBe('c😀');
    await fs.rename(file, file + '.1');
    await fs.writeFile(file, '1234567');
    expect(await read()).toBe('34567');
    await fs.truncate(file, 2);
    expect(await read()).toBe('12');
    await fs.unlink(file);
    expect(await read()).toBe('');
  } finally {
    open.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
