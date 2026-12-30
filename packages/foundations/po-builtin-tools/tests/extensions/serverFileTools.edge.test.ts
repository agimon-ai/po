import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { PO_FS_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { applyHashlineEdits, hashLine, parseFileHeader } from '@agimon-ai/po-hashline';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createServerFindTool,
  createServerLsTool,
  createServerWriteTool as createEdgeWriteTool,
  type FileSystemResolver,
} from '../../src/extensions/workspaces/sessions/(backend)/_lib/serverFileTools.edge';

const platform = createNodePlatform();
const hostCrypto = platform.hostCrypto;
const invocation = { runExit: Effect.runPromiseExit };
const writeTool = (runtime: typeof invocation, resolve?: FileSystemResolver) =>
  createEdgeWriteTool(runtime, resolve, platform.path, hostCrypto);
const lsTool = (runtime: typeof invocation, resolve?: FileSystemResolver) => createServerLsTool(runtime, path, resolve);
const findTool = (runtime: typeof invocation, resolve?: FileSystemResolver) =>
  createServerFindTool(runtime, path, resolve);
let cwd: string;
let hostScope: PoServerScope;
let scope: PoServerScope;
let resolveFileSystem: FileSystemResolver;
let execution: PoHeadlessExecutionContext;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'po-edge-files-'));
  hostScope = await PoServerScope.open('host');
  scope = await PoServerScope.open('session', hostScope);
  await hostScope.bind(PO_FS_CONTRACT, createNodePlatform().env(cwd));
  resolveFileSystem = () => scope.resolve(PO_FS_CONTRACT);
  execution = { cwd } as unknown as PoHeadlessExecutionContext;
});

afterEach(async () => {
  await scope.dispose();
  await hostScope.dispose();
  await rm(cwd, { recursive: true, force: true });
});

// The tool reads the scope's po/fs at call time, so the bound filesystem is visible as soon as it is built.
async function ready<T>(create: (runtime: typeof invocation, resolve?: FileSystemResolver) => T): Promise<T> {
  return create(invocation, resolveFileSystem);
}

function text(result: PoHeadlessToolResult): string {
  const part = result.content[0];
  return part?.type === 'text' ? part.text : '';
}

describe('edge write', () => {
  it('creates parent folders and reports the byte count, tag, and anchors', async () => {
    const tool = await ready(writeTool);
    const result = await tool.execute('w', { path: 'a/b/c.txt', content: 'héllo' }, undefined, undefined, execution);
    const bytes = await readFile(path.join(cwd, 'a/b/c.txt'));
    expect(text(result)).toBe(
      `Successfully wrote 6 bytes to a/b/c.txt\n@file a/b/c.txt#${computeFileTag(bytes, hostCrypto)}\n1#${hashLine('héllo')}|héllo`,
    );
    expect(bytes.toString('utf8')).toBe('héllo');
  });

  it('returns a tag and anchors that a following edit can use without a read', async () => {
    const tool = await ready(writeTool);
    const content = 'one\ntwo\nthree\n';
    const lines = text(await tool.execute('w', { path: 'x.txt', content }, undefined, undefined, execution)).split(
      '\n',
    );
    expect(lines.map(parseFileHeader).find(Boolean)?.tag).toBe(
      computeFileTag(await readFile(path.join(cwd, 'x.txt')), hostCrypto),
    );
    const two = lines.find((line) => line.startsWith('2#'))?.split('|')[0] ?? '';
    expect(applyHashlineEdits(content, [{ from: two, to: two, content: 'TWO' }]).content).toBe('one\nTWO\nthree\n');
  });

  it('caps the returned anchors like read and compacts an oversized line', async () => {
    const tool = await ready(writeTool);
    const content = ['x'.repeat(60_000), ...Array.from({ length: 2500 }, (_, i) => `line ${i}`)].join('\n');
    const out = text(await tool.execute('w', { path: 'big.txt', content }, undefined, undefined, execution));
    expect(out).toContain('[Showing 1999 anchored lines. Use read with offset=2000 to continue.]');
    expect(out.split('\n')[2]?.length).toBeLessThan(60_000);
  });
  it('does not write after cancellation during parent creation', async () => {
    const controller = new AbortController();
    const fs = resolveFileSystem()!;
    const tool = writeTool(invocation, () => ({
      ...fs,
      async createDir(...args) {
        const result = await fs.createDir(...args);
        controller.abort();
        return result;
      },
    }));
    await expect(
      tool.execute('w', { path: 'x.txt', content: 'x' }, controller.signal, undefined, execution),
    ).rejects.toThrow('Operation aborted');
    await expect(readFile(path.join(cwd, 'x.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('observes a committed write once when interrupted before the filesystem returns', async () => {
    const controller = new AbortController();
    const fs = resolveFileSystem()!;
    let writes = 0;
    const tool = writeTool(invocation, () => ({
      ...fs,
      createDir: fs.createDir.bind(fs),
      async writeFile(...args) {
        writes++;
        const result = await fs.writeFile(...args);
        controller.abort();
        return result;
      },
    }));
    const result = await tool.execute('w', { path: 'x.txt', content: 'x' }, controller.signal, undefined, execution);
    expect(text(result)).toContain('Successfully wrote 1 bytes to x.txt');
    expect(writes).toBe(1);
    expect(await readFile(path.join(cwd, 'x.txt'), 'utf8')).toBe('x');
  });

  it('refuses an aborted call without writing', async () => {
    const tool = await ready(writeTool);
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool.execute('w', { path: 'x.txt', content: 'x' }, controller.signal, undefined, execution),
    ).rejects.toThrow('Operation aborted');
    await expect(readFile(path.join(cwd, 'x.txt'))).rejects.toThrow();
  });

  it('fails clearly when the session has no filesystem', async () => {
    const tool = writeTool(invocation);
    await expect(tool.execute('w', { path: 'x', content: '' }, undefined, undefined, execution)).rejects.toThrow(
      'The write tool has no session filesystem.',
    );
  });
});

describe('edge ls', () => {
  it('sorts case-insensitively and marks directories', async () => {
    await mkdir(path.join(cwd, 'src'));
    await writeFile(path.join(cwd, 'B.md'), '');
    await writeFile(path.join(cwd, 'a.ts'), '');
    await writeFile(path.join(cwd, '.env'), '');
    const result = await (await ready(lsTool)).execute('l', {}, undefined, undefined, execution);
    expect(text(result)).toBe(['.env', 'a.ts', 'B.md', 'src/'].join('\n'));
  });

  it('caps entries and says so', async () => {
    for (const name of ['a', 'b', 'c']) await writeFile(path.join(cwd, name), '');
    const result = await (await ready(lsTool)).execute('l', { limit: 2 }, undefined, undefined, execution);
    expect(text(result)).toBe('a\nb\n\n[2 entries limit reached. Use limit=4 for more]');
  });

  it('reports an empty directory and a missing path', async () => {
    const tool = await ready(lsTool);
    expect(text(await tool.execute('l', {}, undefined, undefined, execution))).toBe('(empty directory)');
    await expect(tool.execute('l', { path: 'nope' }, undefined, undefined, execution)).rejects.toThrow(
      'Path not found',
    );
  });
});

describe('edge find', () => {
  beforeEach(async () => {
    await mkdir(path.join(cwd, 'src/deep'), { recursive: true });
    await mkdir(path.join(cwd, 'node_modules/pkg'), { recursive: true });
    await mkdir(path.join(cwd, '.git'), { recursive: true });
    await writeFile(path.join(cwd, 'src/a.ts'), '');
    await writeFile(path.join(cwd, 'src/deep/b.ts'), '');
    await writeFile(path.join(cwd, 'src/deep/c.spec.ts'), '');
    await writeFile(path.join(cwd, 'node_modules/pkg/index.ts'), '');
    await writeFile(path.join(cwd, '.git/hook.ts'), '');
    await writeFile(path.join(cwd, 'readme.md'), '');
  });

  it('bounds concurrent listing and keeps depth-first order across batches', async () => {
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      await mkdir(path.join(cwd, name));
      await writeFile(path.join(cwd, name, 'test.ts'), '');
    }
    const fs = resolveFileSystem()!;
    let active = 0;
    let peak = 0;
    const tool = findTool(invocation, () => ({
      ...fs,
      async listDir(directory, context) {
        peak = Math.max(++active, peak);
        try {
          return await fs.listDir(directory, context);
        } finally {
          active--;
        }
      },
    }));
    const result = await tool.execute('f', { pattern: '*.ts' }, undefined, undefined, execution);
    expect(peak).toBe(4);
    expect(text(result).split('\n')).toEqual([
      'a/test.ts',
      'b/test.ts',
      'c/test.ts',
      'd/test.ts',
      'e/test.ts',
      'src/a.ts',
      'src/deep/b.ts',
      'src/deep/c.spec.ts',
    ]);
  });

  it('finishes a limited DFS without waiting for a stalled sibling and cancels that read', async () => {
    await mkdir(path.join(cwd, 'zzz'));
    const fs = resolveFileSystem()!;
    let interrupted = false;
    const tool = findTool(invocation, () => ({
      ...fs,
      async listDir(directory, context) {
        if (directory !== path.join(cwd, 'zzz')) return fs.listDir(directory, context);
        return new Promise<never>((_, reject) => {
          context.abortSignal?.addEventListener(
            'abort',
            () => {
              interrupted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      },
    }));
    const result = await tool.execute('f', { pattern: '*.ts', limit: 1 }, undefined, undefined, execution);
    expect(text(result)).toContain('src/a.ts');
    expect(interrupted).toBe(true);
  });

  it('defers speculative listing failures until DFS reaches the directory', async () => {
    await mkdir(path.join(cwd, 'zzz'));
    const fs = resolveFileSystem()!;
    const tool = findTool(invocation, () => ({
      ...fs,
      async listDir(directory, context) {
        if (directory === path.join(cwd, 'zzz')) throw new Error('listing failed');
        return fs.listDir(directory, context);
      },
    }));
    expect(text(await tool.execute('f', { pattern: '*.ts', limit: 1 }, undefined, undefined, execution))).toContain(
      'src/a.ts',
    );
    await expect(tool.execute('f', { pattern: '*.ts' }, undefined, undefined, execution)).rejects.toThrow(
      'listing failed',
    );
  });

  it('matches a bare glob by basename and skips node_modules and dot-directories', async () => {
    const result = await (await ready(findTool)).execute('f', { pattern: '*.ts' }, undefined, undefined, execution);
    expect(text(result)).toBe(['src/a.ts', 'src/deep/b.ts', 'src/deep/c.spec.ts'].join('\n'));
  });

  it('matches a path glob and walks a skipped folder the pattern names', async () => {
    const tool = await ready(findTool);
    expect(text(await tool.execute('f', { pattern: 'src/**/*.spec.ts' }, undefined, undefined, execution))).toBe(
      'src/deep/c.spec.ts',
    );
    expect(text(await tool.execute('f', { pattern: 'node_modules/**/*.ts' }, undefined, undefined, execution))).toBe(
      'node_modules/pkg/index.ts',
    );
    expect(text(await tool.execute('f', { pattern: '.git/*' }, undefined, undefined, execution))).toBe('.git/hook.ts');
  });

  it('caps results and reports no match', async () => {
    const tool = await ready(findTool);
    expect(text(await tool.execute('f', { pattern: '*.ts', limit: 1 }, undefined, undefined, execution))).toBe(
      'src/a.ts\n\n[1 results limit reached]',
    );
    expect(text(await tool.execute('f', { pattern: '*.rs' }, undefined, undefined, execution))).toBe(
      'No files found matching pattern',
    );
  });

  it('stops on an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      (await ready(findTool)).execute('f', { pattern: '*' }, controller.signal, undefined, execution),
    ).rejects.toThrow('Operation aborted');
  });
});

it('suggests a listable directory on a missing find root without searching it', async () => {
  await mkdir(path.join(cwd, 'source'));
  const tool = await ready(findTool);
  await expect(
    tool.execute('f', { path: 'soucre', pattern: '*' }, undefined, undefined, execution),
  ).rejects.toMatchObject({
    code: 'not_found',
    message: expect.stringContaining('source"?'),
  });
});
