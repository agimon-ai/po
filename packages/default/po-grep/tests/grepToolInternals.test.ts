import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath, { join } from 'node:path';

import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { groupGrepRows, parseGrepRow, tagGrepResult } from '../src/services/grepTool';

const nodeHostCrypto = createNodePlatform().hostCrypto;
let directory = '';

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-grep-internals-'));
});

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('hashline grep internals', () => {
  it('tags four files at a time, reading each once and retaining first appearance order', async () => {
    const names = ['z', 'b', 'c', 'a', 'd', 'e'];
    await Promise.all(names.map((name) => writeFile(join(directory, name), 'needle\nneedle\n')));
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    let checking = 0;
    let metadataPeak = 0;
    const info = filesystem.fileInfo.bind(filesystem);
    const metadata = vi.spyOn(filesystem, 'fileInfo').mockImplementation(async (path, context) => {
      metadataPeak = Math.max(++checking, metadataPeak);
      try {
        return await info(path, context);
      } finally {
        checking--;
      }
    });
    const open = vi.spyOn(filesystem, 'openBinaryReader');
    const text = names.flatMap((name) => [`${name}:1:needle`, `${name}:2:needle`]).join('\n');
    let active = 0;
    let peak = 0;
    const result = await tagGrepResult(
      { content: [{ type: 'text', text }] },
      { pattern: 'needle' },
      directory,
      undefined,
      filesystem,
      hostPath,
      nodeHostCrypto,
      async (path) => {
        peak = Math.max(++active, peak);
        await new Promise((resolve) => setTimeout(resolve, path.endsWith('z') ? 30 : 1));
        active--;
        return true;
      },
    );
    expect(metadataPeak).toBe(4);
    expect(metadata).toHaveBeenCalledTimes(names.length + 1);
    expect(peak).toBe(4);
    expect(open).toHaveBeenCalledTimes(names.length);
    expect(result.content[0]?.text.match(/@file [a-z]/gu)).toEqual(names.map((name) => `@file ${name}`));
  });

  it('skips missing candidates but propagates failures while checking grep rows', async () => {
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const result = { content: [{ type: 'text' as const, text: 'missing.ts:1:needle' }] };
    const tag = () =>
      tagGrepResult(result, { pattern: 'needle' }, directory, undefined, filesystem, hostPath, nodeHostCrypto);
    await expect(tag()).resolves.toBe(result);

    const fileInfo = filesystem.fileInfo.bind(filesystem);
    vi.spyOn(filesystem, 'fileInfo').mockImplementation((path, context) => {
      if (path === join(directory, 'missing.ts')) throw new Error('metadata unavailable');
      return fileInfo(path, context);
    });
    await expect(tag()).rejects.toThrow('metadata unavailable');
  });

  it('parses the earliest native delimiter and preserves context rows', () => {
    expect(parseGrepRow('nested/a.ts:2: value :42: tail')).toEqual([{ path: 'nested/a.ts', line: 2, match: true }]);
    expect(parseGrepRow('nested/a.ts-3- value -42- tail')).toEqual([{ path: 'nested/a.ts', line: 3, match: false }]);
    expect(parseGrepRow('not a grep row')).toEqual([]);
  });

  it('resolves Windows drive and UNC rows with the injected path service', () => {
    const root = 'C:\\repo';
    const rows = ['src\\a.ts', 'D:\\other\\b.ts', '\\\\server\\share\\c.ts'].map((path) => ({
      path,
      line: 1,
      match: true,
    }));
    const groups = groupGrepRows(rows, root, true, root, hostPath.win32);
    expect([...groups.keys()]).toEqual(rows.map(({ path }) => hostPath.win32.resolve(root, path)));
  });

  it('groups file and directory rows while a match wins over duplicate context', () => {
    const rows = [
      { path: 'a.ts', line: 2, match: false },
      { path: 'a.ts', line: 2, match: true },
      { path: 'a.ts', line: 2, match: false },
    ];
    const directoryGroups = groupGrepRows(rows, directory, true, directory, hostPath);
    expect([...directoryGroups.values()][0]?.rows.get(2)).toBe(true);
    expect([...directoryGroups.values()][0]?.nativeRows).toEqual([]);
    const file = join(directory, 'a.ts');
    const fileGroups = groupGrepRows(rows, file, false, directory, hostPath);
    expect([...fileGroups.keys()]).toEqual([file]);
  });

  it('falls back to the native result for absent, malformed, and stale rows', async () => {
    const noText = { content: [{ type: 'image', data: 'x', mimeType: 'image/png' }], details: undefined };
    await expect(
      tagGrepResult(
        noText as never,
        { pattern: 'needle' },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    ).resolves.toBe(noText);

    const malformed = { content: [{ type: 'text', text: 'unexpected output' }], details: undefined };
    await expect(
      tagGrepResult(
        malformed as never,
        { pattern: 'needle' },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    ).resolves.toBe(malformed);

    await writeFile(join(directory, 'short.ts'), 'one');
    const stale = { content: [{ type: 'text', text: 'short.ts:2: gone' }], details: undefined };
    await expect(
      tagGrepResult(
        stale as never,
        { pattern: 'needle' },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    ).resolves.toBe(stale);
  });

  it('rejects invalid UTF-8 and observes cancellation', async () => {
    await writeFile(join(directory, 'binary.ts'), Buffer.from([0x80, 0x0a, 0x74, 0x77, 0x6f]));
    const binary = { content: [{ type: 'text', text: 'binary.ts:2: two' }], details: undefined };
    await expect(
      tagGrepResult(
        binary as never,
        { pattern: 'two' },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    ).rejects.toThrow('not valid UTF-8');

    const controller = new AbortController();
    controller.abort();
    const native = { content: [{ type: 'text', text: 'binary.ts:2: two' }], details: undefined };
    await expect(
      tagGrepResult(
        native as never,
        { pattern: 'two' },
        directory,
        controller.signal,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    ).rejects.toThrow('Operation aborted');
  });

  it('omits anchors for an oversized file without reading its contents', async () => {
    await writeFile(join(directory, 'oversized.ts'), Buffer.alloc(8 * 1024 * 1024 + 1, 'x'));
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const open = filesystem.openBinaryReader.bind(filesystem);
    const read = vi.fn();
    vi.spyOn(filesystem, 'openBinaryReader').mockImplementation(async (...args) => {
      const result = await open(...args);
      if (result.ok) vi.spyOn(result.value, 'read').mockImplementation(read);
      return result;
    });
    const native = {
      content: [{ type: 'text' as const, text: 'oversized.ts:1: needle' }],
      details: { truncated: true },
    };
    const result = await tagGrepResult(
      native,
      { pattern: 'needle' },
      directory,
      undefined,
      filesystem,
      hostPath,
      nodeHostCrypto,
    );
    expect(result.content[0]?.text).toContain('oversized.ts:1: needle');
    expect(result.content[0]?.text).toContain('anchors omitted (file over 8 MiB)');
    expect(result.content[0]?.text).not.toContain('@file');
    expect(result.details?.truncated).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it('still tags a file exactly at the 8 MiB boundary', async () => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 'x');
    bytes.write('needle\n');
    await writeFile(join(directory, 'boundary.ts'), bytes);
    const result = await tagGrepResult(
      { content: [{ type: 'text', text: 'boundary.ts:1: needle' }] },
      { pattern: 'needle' },
      directory,
      undefined,
      new NodeExecutionEnv({ cwd: directory }),
      hostPath,
      nodeHostCrypto,
    );
    expect(result.content[0]?.text).toContain('@file boundary.ts#');
    expect(result.content[0]?.text).not.toContain('anchors omitted');
  });

  it('bounds tagged output independently and preserves the native notice', async () => {
    const lines = Array.from({ length: 130 }, (_, index) => `needle ${index} ${'x'.repeat(490)}`);
    await writeFile(join(directory, 'large.ts'), lines.join('\n'));
    const rows = lines.map((line, index) => `large.ts:${index + 1}: ${line}`).join('\n');
    const native = { content: [{ type: 'text', text: `${rows}\n\n[native notice]` }], details: undefined };

    const result = await tagGrepResult(
      native as never,
      { pattern: 'needle' },
      directory,
      undefined,
      new NodeExecutionEnv({ cwd: directory }),
      hostPath,
      nodeHostCrypto,
    );
    const output = result.content[0];
    expect(output?.type).toBe('text');
    if (output?.type !== 'text') throw new Error('Expected text output');
    expect(output.text).toContain('tagged output limit reached');
    expect(output.text).toContain('[native notice]');
    expect(result.details?.truncation?.truncated).toBe(true);
  });
});
