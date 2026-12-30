import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath, { join } from 'node:path';

import { hashLine, parseFileHeader } from '@agimon-ai/po-hashline';
import { computeFileTag as computeFileTagWithCrypto } from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EDIT_PROMPT_GUIDELINES,
  executeHashlineEdit as executeHashlineEditWithHost,
  createHashlineEditTool as createHashlineEditToolWithHost,
  createHeadlessEditTool as createHeadlessEditToolWithHost,
  editFailure,
} from '../src/services/editTool';

const hostCrypto = createNodePlatform().hostCrypto;
const host = { paths: hostPath, hostCrypto };
const computeFileTag = (bytes: Uint8Array) => computeFileTagWithCrypto(bytes, hostCrypto);
const createHashlineEditTool = (fs: Parameters<typeof createHashlineEditToolWithHost>[0]) =>
  createHashlineEditToolWithHost(fs, host);
const createHeadlessEditTool = (fs: Parameters<typeof createHeadlessEditToolWithHost>[0]) =>
  createHeadlessEditToolWithHost(fs, host);
const executeHashlineEdit = (
  params: Parameters<typeof executeHashlineEditWithHost>[0],
  cwd: Parameters<typeof executeHashlineEditWithHost>[1],
  signal: Parameters<typeof executeHashlineEditWithHost>[2],
  fs: Parameters<typeof executeHashlineEditWithHost>[3],
) => executeHashlineEditWithHost(params, cwd, signal, fs, host);
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-edit-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function anchor(line: number, content: string): string {
  return `${line}#${hashLine(content)}`;
}

/** The @file tag and N#abc anchors an agent would copy from a tool result. */
function hashline(text: string): { tag: string; anchors: Map<number, string> } {
  const lines = text.split('\n');
  const tag = lines.map(parseFileHeader).find((header) => header !== undefined)?.tag;
  if (!tag) throw new Error(`No @file header in: ${text}`);
  const anchors = new Map<number, string>();
  for (const line of lines) {
    const match = /^(\d+)#([a-z]{3})\|/u.exec(line);
    if (match) anchors.set(Number(match[1]), `${match[1]}#${match[2]}`);
  }
  return { tag, anchors };
}

function at(anchors: Map<number, string>, line: number): string {
  const value = anchors.get(line);
  if (!value) throw new Error(`No anchor for line ${line}`);
  return value;
}

describe('hashline edit execution', () => {
  it('registers only edit', () => {
    expect(createHashlineEditTool(new NodeExecutionEnv({ cwd: directory })).name).toBe('edit');
  });

  it('shares every edit guideline with the headless tool', () => {
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    expect(EDIT_PROMPT_GUIDELINES).toHaveLength(4);
    expect(createHeadlessEditTool(filesystem).promptGuidelines).toEqual(EDIT_PROMPT_GUIDELINES);
    expect(createHashlineEditTool(filesystem).promptGuidelines).toEqual(EDIT_PROMPT_GUIDELINES);
  });

  it('returns the new tag and shifted anchors so a second edit needs no read', async () => {
    const path = join(directory, 'chain.txt');
    const original = Array.from({ length: 10 }, (_, index) => `l${index + 1}`);
    const bytes = Buffer.from(original.join('\n'));
    await writeFile(path, bytes);
    const filesystem = new NodeExecutionEnv({ cwd: directory });

    const first = await executeHashlineEdit(
      {
        path: 'chain.txt',
        hash: computeFileTag(bytes),
        edits: [
          { from: anchor(2, 'l2'), to: anchor(2, 'l2'), content: 'X\nY' },
          { from: anchor(8, 'l8'), to: anchor(8, 'l8'), content: '' },
        ],
      },
      directory,
      undefined,
      filesystem,
    );
    const text = first.content[0].text;
    expect(text).toContain('Edited chain.txt (2 ranges).');
    expect(text).toContain('[lines 1-4, was 1-3]');
    expect(text).toContain('[lines 8-9, was 7-9]');
    expect(text).toContain(`8#${hashLine('l7')}|l7`);
    expect(text).toContain(`9#${hashLine('l9')}|l9`);
    expect(text).toContain('[Earlier anchors stay valid above line 2; re-read for other lines.]');
    const { tag, anchors } = hashline(text);
    expect(tag).toBe(computeFileTag(await readFile(path)));

    const second = await executeHashlineEdit(
      {
        path: 'chain.txt',
        hash: tag,
        edits: [
          { from: at(anchors, 3), to: at(anchors, 3), content: 'Z' },
          { from: at(anchors, 9), to: at(anchors, 9), content: 'L9' },
        ],
      },
      directory,
      undefined,
      filesystem,
    );
    expect(second.content[0].text).toContain('[Earlier anchors outside the edited ranges are still valid.]');
    expect(await readFile(path, 'utf8')).toBe('l1\nX\nZ\nl3\nl4\nl5\nl6\nl7\nL9\nl10');
  });

  it('returns an anchor for the empty line left after deleting every line', async () => {
    const path = join(directory, 'empty.txt');
    const bytes = Buffer.from('one\ntwo');
    await writeFile(path, bytes);
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const result = await executeHashlineEdit(
      { path: 'empty.txt', hash: computeFileTag(bytes), edits: [{ from: anchor(1, 'one'), to: anchor(2, 'two') }] },
      directory,
      undefined,
      filesystem,
    );
    expect(result.content[0].text).toContain(`1#${hashLine('')}|`);
    const { tag, anchors } = hashline(result.content[0].text);
    await executeHashlineEdit(
      { path: 'empty.txt', hash: tag, edits: [{ from: at(anchors, 1), to: at(anchors, 1), content: 'new' }] },
      directory,
      undefined,
      filesystem,
    );
    expect(await readFile(path, 'utf8')).toBe('new');
  });

  it('caps a large replacement and points to read for the rest', async () => {
    const path = join(directory, 'large-edit.txt');
    const bytes = Buffer.from('one');
    await writeFile(path, bytes);
    const content = Array.from({ length: 3000 }, (_, index) => `line ${index}`).join('\n');
    const result = await executeHashlineEdit(
      {
        path: 'large-edit.txt',
        hash: computeFileTag(bytes),
        edits: [{ from: anchor(1, 'one'), to: anchor(1, 'one'), content }],
      },
      directory,
      undefined,
      new NodeExecutionEnv({ cwd: directory }),
    );
    const text = result.content[0].text;
    expect(text).toContain('[More changed lines omitted. Use read for remaining anchors.]');
    expect(hashline(text).tag).toBe(computeFileTag(await readFile(path)));
    expect(text).not.toContain('2999#');
  });

  it('returns a failed headless edit with a fixed failure reason, keeping the message in the text only', async () => {
    await writeFile(join(directory, 'safe.txt'), 'one');
    const tool = createHeadlessEditTool(new NodeExecutionEnv({ cwd: directory }));
    const result = await tool.execute(
      'id',
      { path: 'safe.txt', hash: 'AAAAAAAA', edits: [{ from: anchor(1, 'one'), to: anchor(1, 'one'), content: 'x' }] },
      undefined,
      undefined,
      { cwd: directory } as never,
    );
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('Stale file hash') }],
      details: { failure: { kind: 'validation', reason: 'stale_hash' } },
    });
    expect(editFailure(new Error('Stale line anchor 2#aaa. Current anchor is 2#bbb.'))).toEqual({
      kind: 'validation',
      reason: 'stale_anchor',
    });
    expect(editFailure(Object.assign(new Error('gone'), { code: 'ENOENT' }))).toEqual({
      kind: 'not_found',
      reason: 'ENOENT',
    });
    expect(editFailure(new RangeError('anything'))).toEqual({ kind: 'unknown', reason: 'RangeError' });
  });

  it('refuses a 9 MiB file without writing or changing its bytes', async () => {
    const path = join(directory, 'large.txt');
    const bytes = Buffer.alloc(9 * 1024 * 1024, 0x78);
    await writeFile(path, bytes);
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const write = vi.spyOn(filesystem, 'writeFile');
    await expect(
      executeHashlineEdit(
        {
          path: 'large.txt',
          hash: computeFileTag(bytes),
          edits: [{ from: anchor(1, 'x'), to: anchor(1, 'x'), content: 'after' }],
        },
        directory,
        undefined,
        filesystem,
      ),
    ).rejects.toThrow('File is over 8 MiB, hashline edit refuses; use runner log tools for logs.');
    expect(write).not.toHaveBeenCalled();
    expect((await readFile(path)).equals(bytes)).toBe(true);
  });

  it('bounds the second snapshot read when a file grows during edit preparation', async () => {
    const path = join(directory, 'growing.txt');
    const bytes = Buffer.from('before');
    const grown = Buffer.alloc(9 * 1024 * 1024, 0x78);
    await writeFile(path, bytes);
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const open = filesystem.openBinaryReader.bind(filesystem);
    let reads = 0;
    vi.spyOn(filesystem, 'openBinaryReader').mockImplementation(async (...args) => {
      reads += 1;
      if (reads === 2) await writeFile(path, grown);
      return open(...args);
    });
    const write = vi.spyOn(filesystem, 'writeFile');
    await expect(
      executeHashlineEdit(
        {
          path: 'growing.txt',
          hash: computeFileTag(bytes),
          edits: [{ from: anchor(1, 'before'), to: anchor(1, 'before'), content: 'after' }],
        },
        directory,
        undefined,
        filesystem,
      ),
    ).rejects.toThrow('over 8 MiB');
    expect(reads).toBe(2);
    expect(write).not.toHaveBeenCalled();
    expect((await readFile(path)).equals(grown)).toBe(true);
  });

  it('rejects cancellation and missing files without mutation', async () => {
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const params = { path: 'missing.txt', hash: 'AAAAAAAA', edits: [] };
    const controller = new AbortController();
    controller.abort();
    await expect(executeHashlineEdit(params, directory, controller.signal, filesystem)).rejects.toThrow(
      'Operation aborted',
    );
    await expect(executeHashlineEdit(params, directory, undefined, filesystem)).rejects.toMatchObject({
      _tag: 'EditMissing',
      code: 'ENOENT',
    });
  });

  it('finishes a committed write when cancellation arrives after the final guard', async () => {
    const path = join(directory, 'committed.txt');
    const bytes = Buffer.from('before');
    await writeFile(path, bytes);
    const controller = new AbortController();
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const write = filesystem.writeFile.bind(filesystem);
    vi.spyOn(filesystem, 'writeFile').mockImplementation(async (...args) => {
      controller.abort();
      return write(...args);
    });
    await executeHashlineEdit(
      {
        path: 'committed.txt',
        hash: computeFileTag(bytes),
        edits: [{ from: anchor(1, 'before'), to: anchor(1, 'before'), content: 'after' }],
      },
      directory,
      controller.signal,
      filesystem,
    );
    expect(controller.signal.aborted).toBe(true);
    expect(await readFile(path, 'utf8')).toBe('after');
  });

  it('rejects a changed second snapshot below the cap without overwriting it', async () => {
    const path = join(directory, 'changed.txt');
    const bytes = Buffer.from('before');
    await writeFile(path, bytes);
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const open = filesystem.openBinaryReader.bind(filesystem);
    let reads = 0;
    vi.spyOn(filesystem, 'openBinaryReader').mockImplementation(async (...args) => {
      reads += 1;
      if (reads === 2) await writeFile(path, 'external change');
      return open(...args);
    });
    await expect(
      executeHashlineEdit(
        {
          path: 'changed.txt',
          hash: computeFileTag(bytes),
          edits: [{ from: anchor(1, 'before'), to: anchor(1, 'before'), content: 'after' }],
        },
        directory,
        undefined,
        filesystem,
      ),
    ).rejects.toThrow('The file changed while the edit was being prepared');
    expect(await readFile(path, 'utf8')).toBe('external change');
  });

  it('uses handle metadata and revalidates the exact bytes even for a same-size change', async () => {
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const file = join(directory, 'equal.txt');
    await writeFile(file, 'one');
    const info = vi.spyOn(filesystem, 'fileInfo');
    const write = vi.spyOn(filesystem, 'writeFile');
    const open = filesystem.openBinaryReader.bind(filesystem);
    const reads = vi
      .spyOn(filesystem, 'openBinaryReader')
      .mockImplementationOnce(open)
      .mockImplementationOnce(async (...args) => {
        await writeFile(file, 'two');
        return open(...args);
      });
    const line = anchor(1, 'one');
    await expect(
      executeHashlineEdit(
        {
          path: 'equal.txt',
          hash: computeFileTag(Buffer.from('one')),
          edits: [{ from: line, to: line, content: 'new' }],
        },
        directory,
        undefined,
        filesystem,
      ),
    ).rejects.toThrow('changed while');
    expect(info).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('two');
  });

  it('does not write when the replacement is unchanged', async () => {
    const path = join(directory, 'unchanged.txt');
    const bytes = Buffer.from('before');
    await writeFile(path, bytes);
    const filesystem = new NodeExecutionEnv({ cwd: directory });
    const write = vi.spyOn(filesystem, 'writeFile');
    const result = await executeHashlineEdit(
      {
        path: 'unchanged.txt',
        hash: computeFileTag(bytes),
        edits: [{ from: anchor(1, 'before'), to: anchor(1, 'before'), content: 'before' }],
      },
      directory,
      undefined,
      filesystem,
    );
    expect(result.content[0].text).toBe(
      `No changes needed in unchanged.txt.\n@file unchanged.txt#${computeFileTag(bytes)}\n[Earlier anchors are still valid.]`,
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('preserves BOM, CRLF, and permissions while applying deduplicated snapshot ranges', async () => {
    const path = join(directory, 'mode.txt');
    const bytes = Buffer.from('\ufeffone\r\ntwo\r\nthree\r\n', 'utf8');
    await writeFile(path, bytes);
    await chmod(path, 0o640);

    const replacement = { from: anchor(2, 'two'), to: anchor(2, 'two'), content: 'TWO\n' };
    const result = await executeHashlineEdit(
      {
        path: 'mode.txt',
        hash: computeFileTag(bytes),
        edits: [replacement, { from: anchor(3, 'three'), to: anchor(3, 'three'), content: '' }, replacement],
      },
      directory,
      undefined,
      new NodeExecutionEnv({ cwd: directory }),
    );

    expect(await readFile(path)).toEqual(Buffer.from('\ufeffone\r\nTWO\r\n', 'utf8'));
    expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect(result.content[0].text).toContain('Edited mode.txt (2 ranges).');
    expect(hashline(result.content[0].text).tag).toBe(computeFileTag(await readFile(path)));
    expect(result.content[0].text).toContain(`2#${hashLine('TWO')}|TWO`);
    expect(result.details).toMatchObject({ diff: expect.any(String), patch: expect.any(String), firstChangedLine: 2 });
  });

  it('preserves mixed endings on untouched lines', async () => {
    const path = join(directory, 'mixed.txt');
    const bytes = Buffer.from('a\r\nb\nc\r\n');
    await writeFile(path, bytes);
    await executeHashlineEdit(
      {
        path: 'mixed.txt',
        hash: computeFileTag(bytes),
        edits: [{ from: anchor(3, 'c'), to: anchor(3, 'c'), content: 'C' }],
      },
      directory,
      undefined,
      new NodeExecutionEnv({ cwd: directory }),
    );
    expect(await readFile(path, 'utf8')).toBe('a\r\nb\nC\r\n');
  });

  it.each([
    ['LF', 'one\ntwo\nthree'],
    ['CRLF', 'one\r\ntwo\r\nthree'],
  ])('deletes a terminal range without adding a newline to %s files', async (_name, original) => {
    const path = join(directory, 'terminal.txt');
    const bytes = Buffer.from(original);
    await writeFile(path, bytes);
    await executeHashlineEdit(
      {
        path: 'terminal.txt',
        hash: computeFileTag(bytes),
        edits: [{ from: anchor(2, 'two'), to: anchor(3, 'three') }],
      },
      directory,
      undefined,
      new NodeExecutionEnv({ cwd: directory }),
    );
    expect(await readFile(path, 'utf8')).toBe('one');
  });

  it('rejects stale file tags, stale anchors, and overlapping edits without mutation', async () => {
    const path = join(directory, 'safe.txt');
    const original = 'one\ntwo\nthree';
    const bytes = Buffer.from(original);
    await writeFile(path, bytes);

    await expect(
      executeHashlineEdit(
        {
          path: 'safe.txt',
          hash: 'AAAAAAAA',
          edits: [{ from: anchor(1, 'one'), to: anchor(1, 'one'), content: 'ONE' }],
        },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
      ),
    ).rejects.toThrow('Stale file hash');
    await expect(
      executeHashlineEdit(
        {
          path: 'safe.txt',
          hash: computeFileTag(bytes),
          edits: [{ from: '2#aaa', to: '2#aaa', content: 'TWO' }],
        },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
      ),
    ).rejects.toThrow('Stale line anchor');
    await expect(
      executeHashlineEdit(
        {
          path: 'safe.txt',
          hash: computeFileTag(bytes),
          edits: [
            { from: anchor(1, 'one'), to: anchor(2, 'two'), content: 'first' },
            { from: anchor(2, 'two'), to: anchor(3, 'three'), content: 'second' },
          ],
        },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
      ),
    ).rejects.toThrow('Overlapping edit ranges');
    expect(await readFile(path, 'utf8')).toBe(original);
  });

  it('fails closed on invalid UTF-8', async () => {
    const path = join(directory, 'binary.txt');
    const bytes = Buffer.from([0x80, 0x0a, 0x74, 0x77, 0x6f]);
    await writeFile(path, bytes);
    await expect(
      executeHashlineEdit(
        {
          path: 'binary.txt',
          hash: computeFileTag(bytes),
          edits: [{ from: anchor(2, 'two'), to: anchor(2, 'two'), content: 'TWO' }],
        },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
      ),
    ).rejects.toThrow('not valid UTF-8');
    expect((await readFile(path)).equals(bytes)).toBe(true);
  });

  it.each(['queued.txt', 'alias.txt'])('serializes edits against a shared snapshot via %s', async (secondPath) => {
    const path = join(directory, 'queued.txt');
    if (secondPath !== 'queued.txt') await symlink(path, join(directory, secondPath));
    const bytes = Buffer.from('before');
    await writeFile(path, bytes);
    const params = {
      path: 'queued.txt',
      hash: computeFileTag(bytes),
      edits: [{ from: anchor(1, 'before'), to: anchor(1, 'before'), content: 'after' }],
    };
    const results = await Promise.allSettled([
      executeHashlineEdit(params, directory, undefined, new NodeExecutionEnv({ cwd: directory })),
      executeHashlineEdit(
        { ...params, path: secondPath },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
      ),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({
      _tag: 'EditRejected',
      reason: 'stale_hash',
    });
    expect(await readFile(path, 'utf8')).toBe('after');
  });
});
