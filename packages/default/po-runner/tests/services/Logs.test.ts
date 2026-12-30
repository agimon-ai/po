import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { READ_CHUNK_BYTES } from '../../src/constants/logReader';
import { LOG_MAX_BYTES_ENV } from '../../src/exports/config';
import { LogFile } from '../../src/services/logFile';
import { filterLogText, LogReader, summarizeLog } from '../../src/services/logReader';
import { getResultMaxBytes } from '../../src/services/runnerConfig';
import { RunnerPaths } from '../../src/services/runnerPaths';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();

let directory: string;
let previousMaxBytes: string | undefined;

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-logs-')));
  previousMaxBytes = process.env[LOG_MAX_BYTES_ENV];
});

afterEach(() => {
  if (previousMaxBytes === undefined) delete process.env[LOG_MAX_BYTES_ENV];
  else process.env[LOG_MAX_BYTES_ENV] = previousMaxBytes;
  fs.rmSync(directory, { recursive: true, force: true });
});

function logFile(): LogFile {
  return new LogFile(
    new RunnerPaths(directory, { PO_SESSION_TEMP_DIR: directory, PO_SESSION_ID: 'logs-test' }, platform),
    platform,
  );
}

describe('LogFile', () => {
  it('keeps concurrent appends ordered and drains them before closing', async () => {
    const writer = await logFile().open('ordered');
    const chunks = Array.from({ length: 100 }, (_, index) => `${index}\n`);
    const writes = chunks.map((chunk) => writer.append(chunk));
    const closed = writer.close();
    await Promise.all([...writes, closed]);
    expect(fs.readFileSync(writer.path, 'utf8')).toBe(chunks.join(''));
    expect(writer.size()).toBe(Buffer.byteLength(chunks.join('')));
    await expect(writer.close()).resolves.toBeUndefined();
    await expect(writer.append('late')).rejects.toThrow('Runner log is closed');
  });

  it('appends to the runner log and reports bytes written', async () => {
    const writer = await logFile().open('api');
    await writer.append('one\n');
    await writer.append('two\n');
    await writer.close();

    expect(fs.readFileSync(writer.path, 'utf8')).toBe('one\ntwo\n');
    expect(writer.path).toBe(path.join(directory, 'po-runner', 'logs-test', 'logs', 'api.log'));
  });

  it('counts bytes rather than characters', async () => {
    const writer = await logFile().open('api');
    await writer.append('café\n');
    await writer.close();
    expect(writer.size()).toBe(6);
  });

  it('truncates output left by a previous runner of the same name', async () => {
    const previous = await logFile().open('api');
    await previous.append('stale\n');
    await previous.close();
    const writer = await logFile().open('api');
    await writer.append('fresh\n');
    await writer.close();

    expect(fs.readFileSync(writer.path, 'utf8')).toBe('fresh\n');
  });

  it('preserves all output even when the legacy size ceiling is exceeded', async () => {
    process.env[LOG_MAX_BYTES_ENV] = '8';
    const writer = await logFile().open('api');
    await writer.append('12345678');
    await writer.append('complete\n');
    await writer.close();

    expect(fs.readFileSync(writer.path, 'utf8')).toBe('12345678complete\n');
    expect(fs.existsSync(`${writer.path}.1`)).toBe(false);
    expect(writer.size()).toBe(17);
  });

  it('keeps the entire long run while the advertised byte and line counts stay honest', async () => {
    const ceiling = 512;
    process.env[LOG_MAX_BYTES_ENV] = String(ceiling);
    const writer = await logFile().open('api');
    const line = `${'x'.repeat(63)}\n`;
    for (let index = 0; index < 500; index += 1) await writer.append(line);
    await writer.close();

    const logPath = writer.path;
    expect(fs.statSync(logPath).size).toBe(500 * Buffer.byteLength(line));
    expect(fs.existsSync(`${logPath}.1`)).toBe(false);
    const text = fs.readFileSync(logPath, 'utf8');
    expect(Buffer.byteLength(text, 'utf8')).toBe(writer.size());
    expect(text.split('\n').length - 1).toBe(writer.size() / line.length);
  });

  it('tolerates being closed twice', async () => {
    const writer = await logFile().open('api');
    await writer.close();
    expect(async () => await writer.close()).not.toThrow();
  });

  it('creates the log directory when it is missing', async () => {
    const nested = path.join(directory, 'nested');
    const writer = await new LogFile(
      new RunnerPaths(
        directory,
        {
          PO_SESSION_TEMP_DIR: nested,
          PO_SESSION_ID: 'logs-test',
        },
        platform,
      ),
      platform,
    ).open('api');
    await writer.close();
    expect(fs.existsSync(writer.path)).toBe(true);
  });
});

describe('LogReader', () => {
  const reader = new LogReader(platform);

  function write(name: string, contents: string): string {
    const file = path.join(directory, name);
    fs.writeFileSync(file, contents);
    return file;
  }

  it('reports a missing log rather than throwing', async () => {
    const slice = await reader.read(path.join(directory, 'absent.log'));
    expect(slice).toMatchObject({ text: '', lineCount: 0, totalLines: 0, fileSize: 0, exists: false });
  });

  it('returns the whole file when it is shorter than the tail', async () => {
    const file = write('api.log', 'one\ntwo\n');
    const slice = await reader.read(file);
    expect(slice.text).toBe('one\ntwo\n');
    expect(slice.lineCount).toBe(2);
    expect(slice.totalLines).toBe(2);
    expect(slice.fileSize).toBe(8);
  });

  it('keeps the tail and still reports the full line count', async () => {
    const file = write('api.log', Array.from({ length: 10 }, (_, index) => `line-${index}`).join('\n'));
    const slice = await reader.read(file, { lines: 3 });

    expect(slice.text).toBe('line-7\nline-8\nline-9');
    expect(slice.lineCount).toBe(3);
    expect(slice.totalLines).toBe(10);
  });

  it('reports the whole file as complete when it ends on a newline', async () => {
    const file = write('whole.log', 'one\ntwo\n');
    expect((await reader.read(file)).completeBytes).toBe(8);
  });

  it('stops completeBytes at the last newline when the runner is caught mid-line', async () => {
    // A follower resumes here, so the fragment arrives as part of its whole
    // line rather than split across the slice and the first appended chunk.
    const file = write('partial.log', 'one\ntwo\nthr');
    const slice = await reader.read(file);

    expect(slice.fileSize).toBe(11);
    expect(slice.completeBytes).toBe(8);
    // The fragment is still returned: a finished run whose last line never got
    // a newline would otherwise lose it entirely.
    expect(slice.text).toBe('one\ntwo\nthr');
  });

  it('counts completeBytes in bytes, not characters', async () => {
    // A multi-byte line would put the resume offset in the wrong place if the
    // scan counted decoded characters.
    const file = write('utf8.log', 'héllo\n');
    expect((await reader.read(file)).completeBytes).toBe(7);
  });

  it('reports no line numbers for a plain tail, whose numbers run unbroken', async () => {
    const file = write('plain.log', 'one\ntwo\n');
    expect((await reader.read(file)).lineNumbers).toBeUndefined();
  });

  it('numbers grep results, so a reader can tell where the gaps are', async () => {
    const file = write('grep.log', 'alpha\nbeta\ngamma\nalpha\n');
    const slice = await reader.read(file, { grep: 'alpha' });

    expect(slice.text).toBe('alpha\nalpha');
    expect(slice.lineNumbers).toEqual([1, 4]);
  });

  it('numbers context lines too, so a gap is a real gap and not a dropped context line', async () => {
    const file = write('context.log', 'one\ntwo\nmatch\nfour\nfive\nsix\nmatch\n');
    const slice = await reader.read(file, { grep: 'match', contextLines: 1 });

    expect(slice.lineNumbers).toEqual([2, 3, 4, 6, 7]);
  });

  it('scans a large append-only log without loading the complete file into memory', async () => {
    const contents = `${Array.from({ length: 20_000 }, (_, index) => `line-${index}`).join('\n')}\n`;
    const file = write('large.log', contents);
    const readFile = vi.spyOn(fs, 'readFileSync');

    try {
      const slice = await reader.read(file, { lines: 3 });
      expect(slice.text).toBe('line-19997\nline-19998\nline-19999\n');
      expect(slice.totalLines).toBe(20_000);
      expect(slice.fileSize).toBe(Buffer.byteLength(contents));
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      readFile.mockRestore();
    }
  });

  it.each(['after', 'after\n'])('bounds a 10 MiB record followed by %j and preserves metadata', async (ending) => {
    const contents = `${'x'.repeat(10 * 1024 * 1024)}\n${ending}`;
    const file = write('long.log', contents);
    const slice = await reader.read(file);

    expect(Buffer.byteLength(slice.text)).toBeLessThanOrEqual(getResultMaxBytes());
    expect(slice.text).toContain('truncated');
    expect(slice.text).toContain('after');
    expect(slice.totalLines).toBe(2);
    expect(slice.fileSize).toBe(Buffer.byteLength(contents));
    expect(slice.completeBytes).toBe(ending.endsWith('\n') ? Buffer.byteLength(contents) : 10 * 1024 * 1024 + 1);
    expect(slice.lineCount).toBe(1);

    const summary = await summarizeLog(file, undefined, undefined, undefined, undefined, platform);
    expect(Buffer.byteLength(summary.tail)).toBeLessThanOrEqual(getResultMaxBytes());
    expect(summary.tail).toContain('[line truncated]');
    expect(summary.tail).toContain('after');
    expect(summary.bytes).toBe(Buffer.byteLength(contents));
    expect(summary.lines).toBe(2);
  });

  it('caps a newline-free UTF-8 record and counts it once', async () => {
    const contents = '😀'.repeat(3 * 1024 * 1024);
    const file = write('utf8-long.log', contents);
    const slice = await reader.read(file);
    expect(Buffer.byteLength(slice.text)).toBeLessThanOrEqual(getResultMaxBytes());
    expect(slice.text).toContain('[line truncated]');
    expect(slice.text).not.toContain('�');
    expect(slice).toMatchObject({
      totalLines: 1,
      lineCount: 1,
      completeBytes: 0,
      fileSize: Buffer.byteLength(contents),
    });
    const summary = await summarizeLog(file, undefined, undefined, undefined, undefined, platform);
    expect(summary).toMatchObject({ bytes: Buffer.byteLength(contents), lines: 1 });
    expect(summary.tail).toContain('[line truncated]');
    expect(Buffer.byteLength(summary.tail)).toBeLessThanOrEqual(getResultMaxBytes());
  });

  it('bounds retained output and grep context even with enormous requested line counts', async () => {
    const contents = `${'a'.repeat(100)}\n`.repeat(2000) + 'match\nafter\n';
    const file = write('context-large.log', contents);
    for (const query of [{ lines: 1_000_000 }, { lines: 1_000_000, grep: 'match', contextLines: 1_000_000 }]) {
      const slice = await reader.read(file, query);
      expect(Buffer.byteLength(slice.text)).toBeLessThanOrEqual(getResultMaxBytes());
      expect(slice.text).toContain('truncated');
      expect(slice.text).toContain('after');
      expect(slice.totalLines).toBe(2002);
      if (slice.lineNumbers) {
        expect(slice.lineNumbers).toHaveLength(slice.lineCount);
        expect(slice.lineNumbers.at(-1)).toBe(2002);
      }
    }
  });

  it('preserves ordinary grep matches across read chunks, including split UTF-8 characters', async () => {
    const padding = `${'x'.repeat(READ_CHUNK_BYTES - 4)}\n`;
    const file = write('chunks.log', `${padding}a😀needle\nafter`);
    const slice = await reader.read(file, { grep: 'a😀needle', contextLines: 1 });
    expect(slice.text).toContain('a😀needle\nafter');
    expect(slice.lineNumbers?.slice(-2)).toEqual([2, 3]);
    expect(slice.totalLines).toBe(3);
  });

  it('returns nothing when zero lines are requested', async () => {
    const file = write('api.log', 'one\ntwo\n');
    expect((await reader.read(file, { lines: 0 })).text).toBe('');
  });

  it('greps the whole file, not just the tail', async () => {
    const lines = Array.from({ length: 500 }, (_, index) => (index === 0 ? 'boom happened' : `line-${index}`));
    const file = write('api.log', lines.join('\n'));

    const slice = await reader.read(file, { grep: 'boom' });
    expect(slice.text).toBe('boom happened');
    expect(slice.totalLines).toBe(500);
  });

  it('matches case-insensitively when asked', async () => {
    const file = write('api.log', 'Boom\nquiet\n');
    expect((await reader.read(file, { grep: 'boom' })).text).toBe('');
    expect((await reader.read(file, { grep: 'boom', ignoreCase: true })).text).toBe('Boom');
  });

  it('includes context lines around each match', async () => {
    const file = write('api.log', 'a\nb\nmatch\nd\ne\n');
    expect((await reader.read(file, { grep: 'match', contextLines: 1 })).text).toBe('b\nmatch\nd');
  });

  it('merges overlapping context windows instead of repeating lines', async () => {
    const file = write('api.log', 'match\nb\nmatch\nd\n');
    expect((await reader.read(file, { grep: 'match', contextLines: 1 })).text).toBe('match\nb\nmatch\nd');
  });

  it('returns an empty slice when nothing matches', async () => {
    const file = write('api.log', 'one\ntwo\n');
    const slice = await reader.read(file, { grep: 'absent' });
    expect(slice.text).toBe('');
    expect(slice.lineCount).toBe(0);
    expect(slice.exists).toBe(true);
  });
});

describe('filterLogText', () => {
  it('returns unfiltered text when no grep is requested', () => {
    expect(filterLogText('one\ntwo', {})).toBe('one\ntwo');
  });

  it('returns nothing when no line matches', () => {
    expect(filterLogText('one\ntwo', { grep: 'absent' })).toBe('');
  });

  it('matches without case sensitivity and merges adjacent context windows', () => {
    expect(filterLogText('A\nhit\nc\nd\nHIT', { grep: 'hit', ignoreCase: true, contextLines: 1 })).toBe(
      'A\nhit\nc\nd\nHIT',
    );
  });

  it('keeps separated matches without inventing context', () => {
    expect(filterLogText('hit\na\nb\nc\nhit', { grep: 'hit' })).toBe('hit\nhit');
  });
});
