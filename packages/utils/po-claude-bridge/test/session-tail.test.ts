import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { readTailRecords } from '../session-tail.js';
import { nodeHost } from './node-host.js';

// Node's fs namespace cannot be spied on in ESM; spy-mode keeps the real implementations.
vi.mock('node:fs', { spy: true });

const directories: string[] = [];
function file(content: string | Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'cb-tail-'));
  directories.push(dir);
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, content);
  return path;
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const line = JSON.stringify({ type: 'sdk_metadata', sessionId: 's1' }) + '\n';

describe('readTailRecords', () => {
  test('returns records and their on-disk byte size', () => {
    const content = JSON.stringify({ type: 'sdk_metadata', value: '日本語' }) + '\n';
    expect(readTailRecords(file(content), nodeHost.fs)).toEqual({
      records: [{ type: 'sdk_metadata', value: '日本語' }],
      size: Buffer.byteLength(content),
    });
  });

  test('drops the partial leading record before decoding UTF-8', () => {
    const content = 'broken prefix 日\n' + line;
    const maxBytes = Buffer.byteLength(line) + 3;
    expect(readTailRecords(file(content), nodeHost.fs, maxBytes)?.records).toEqual([JSON.parse(line)]);
  });

  test('does not parse malformed history outside the cap', () => {
    const content = '{broken\n' + 'x'.repeat(1024 * 1024) + '\n' + line;
    expect(readTailRecords(file(content), nodeHost.fs)).toEqual({ records: [JSON.parse(line)], size: content.length });
  });

  test.each(['', '{broken\n', 'null\n', '1\n', '{}\n', line.trimEnd(), '{"type":"assistant"}\n'])(
    'rejects empty, malformed, invalid-shape or torn tails: %j',
    (content) => expect(readTailRecords(file(content), nodeHost.fs)).toBeUndefined(),
  );

  test('rejects a newest record beyond the cap', () => {
    const content = JSON.stringify({ type: 'sdk_metadata', value: 'x'.repeat(1024 * 1024) }) + '\n';
    expect(readTailRecords(file(content), nodeHost.fs)).toBeUndefined();
  });

  test('rejects invalid UTF-8 instead of replacing bytes in content', () => {
    const content = Buffer.concat([
      Buffer.from('{"type":"sdk_metadata","value":"'),
      Buffer.from([0xff]),
      Buffer.from('"}\n'),
    ]);
    expect(readTailRecords(file(content), nodeHost.fs)).toBeUndefined();
  });

  test('rejects missing files and invalid read bounds', () => {
    expect(readTailRecords('/nonexistent/session.jsonl', nodeHost.fs)).toBeUndefined();
    const path = file(line);
    for (const cap of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 1024 * 1024 + 1])
      expect(readTailRecords(path, nodeHost.fs, cap)).toBeUndefined();
  });
});

test.each(['valid', 'malformed', 'short read'] as const)('closes its file descriptor after %s tails', (kind) => {
  const path = file(kind === 'malformed' ? '{broken\n' : line);
  const close = vi.spyOn(fs, 'closeSync');
  const read = kind === 'short read' ? vi.spyOn(fs, 'readSync').mockReturnValue(0) : undefined;
  try {
    const result = readTailRecords(path, nodeHost.fs);
    if (kind === 'valid') expect(result).toBeDefined();
    else expect(result).toBeUndefined();
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    read?.mockRestore();
    close.mockRestore();
  }
});
