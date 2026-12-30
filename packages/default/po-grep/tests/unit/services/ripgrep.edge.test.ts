import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import paths, { dirname, join } from 'node:path';

import { NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { limitMatches as sharedLimitMatches } from '../../../src/services/matchLimit';
import { limitMatches, runRipgrep } from '../../../src/services/ripgrep/index.edge';

// The edge form must not start a process.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: () => {
    throw new Error('the edge form must not spawn ripgrep');
  },
}));

let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'po-grep-edge-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function build(tree: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(tree)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

const filesystem = (): NodeExecutionEnv => new NodeExecutionEnv({ cwd: root });
const text = (result: Awaited<ReturnType<typeof runRipgrep>>): string => result.content[0]?.text ?? '';

describe('runRipgrep on the edge', () => {
  it('shares the match limiter with the Node form', () => {
    expect(limitMatches).toBe(sharedLimitMatches);
  });

  it('returns ripgrep style rows for a directory, resolved against the working directory', async () => {
    await build({ 'src/a.ts': 'one needle\ntwo\n', 'src/b.ts': 'needle b\n' });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle', path: 'src' },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    expect(text(result)).toBe(`${join(root, 'src/a.ts')}:1:one needle\n${join(root, 'src/b.ts')}:1:needle b`);
    expect(result.details).toBeUndefined();
  });

  it('defaults to the working directory and honors glob, context and case options', async () => {
    await build({ 'a.md': 'x\nNeedle\ny\n', 'a.ts': 'needle\n' });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle', glob: '*.md', ignoreCase: true, context: 1 },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    expect(text(result)).toBe(`${join(root, 'a.md')}-1-x\n${join(root, 'a.md')}:2:Needle\n${join(root, 'a.md')}-3-y`);
  });

  it('says when nothing matched', async () => {
    await build({ 'a.ts': 'nothing\n' });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle' },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    expect(text(result)).toBe('No matches found');
  });

  it('keeps at most the limit and says matches were left out', async () => {
    await build({ 'a.txt': 'needle 1\nneedle 2\nneedle 3\n' });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle', limit: 2 },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    expect(text(result)).toBe(
      `${join(root, 'a.txt')}:1:needle 1\n${join(root, 'a.txt')}:2:needle 2\n\n[Match limit of 2 reached; narrow the pattern or raise the limit]`,
    );
    expect(result.details).toMatchObject({ limited: true });
  });

  it('does not mention a limit that was not exceeded', async () => {
    await build({ 'a.txt': 'needle 1\nneedle 2\n' });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle', limit: 2 },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    expect(text(result)).not.toContain('[');
    expect(result.details).toBeUndefined();
  });

  it('says the output was cut at the 8 MiB cap', async () => {
    const row = `needle ${'x'.repeat(92)}\n`;
    const body = row.repeat(Math.ceil((5 * 1024 * 1024) / row.length));
    await build({ 'a.txt': body, 'b.txt': body });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle' },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    expect(result.details).toMatchObject({ truncated: true });
    expect(text(result)).toMatch(/\n\n\[Output stopped at 8\.0MB; narrow the search\]$/u);
  });

  it('names files too large to read instead of reporting an empty search', async () => {
    await build({ 'huge.txt': 'x'.repeat(8 * 1024 * 1024 + 1), 'ok.txt': 'nothing\n' });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle' },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    expect(text(result)).toBe(`No matches found\n\n[Not searched, over 8.0MB: ${join(root, 'huge.txt')}]`);
    expect(result.details).toMatchObject({ oversized: [join(root, 'huge.txt')] });
  });

  it('keeps matches and still names a file it could not read', async () => {
    await build({ 'bad.txt': 'needle\n', 'good.txt': 'needle\n' });
    const inner = filesystem();
    const failing = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'openBinaryReader') return Reflect.get(target, property, receiver);
        return async (path: string, ...rest: unknown[]) =>
          path.endsWith('bad.txt')
            ? { ok: false, error: Object.assign(new Error('permission denied'), { code: 'permission_denied' }) }
            : (target.openBinaryReader as (...args: unknown[]) => unknown)(path, ...rest);
      },
    });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle' },
      cwd: root,
      signal: undefined,
      filesystem: failing,
    });
    expect(text(result)).toBe(
      `${join(root, 'good.txt')}:1:needle\n\n[Not searched: ${join(root, 'bad.txt')} (permission denied)]`,
    );
  });

  it('keeps every notice in the one trailing block the tagging step reads', async () => {
    // The walk is in path order, so the oversized file is met before the limit stops it.
    await build({ 'b.txt': 'needle 1\nneedle 2\n', '0-huge.txt': 'x'.repeat(8 * 1024 * 1024 + 1) });
    const result = await runRipgrep({
      paths,
      params: { pattern: 'needle', limit: 1 },
      cwd: root,
      signal: undefined,
      filesystem: filesystem(),
    });
    const notices = text(result).slice(text(result).lastIndexOf('\n\n['));
    expect(notices).toContain('Match limit of 1 reached');
    expect(notices).toContain('Not searched, over 8.0MB');
    expect(text(result).split('\n\n[')).toHaveLength(2);
  });

  it('needs the session filesystem', async () => {
    await expect(runRipgrep({ paths, params: { pattern: 'needle' }, cwd: root, signal: undefined })).rejects.toThrow(
      'filesystem',
    );
  });

  it('rejects a missing path, a bad pattern and cancellation', async () => {
    await build({ 'a.txt': 'needle\n' });
    await expect(
      runRipgrep({
        paths,
        params: { pattern: 'needle', path: 'missing' },
        cwd: root,
        signal: undefined,
        filesystem: filesystem(),
      }),
    ).rejects.toThrow();
    await expect(
      runRipgrep({ paths, params: { pattern: 'needle(' }, cwd: root, signal: undefined, filesystem: filesystem() }),
    ).rejects.toThrow(/regex parse error/u);
    const controller = new AbortController();
    controller.abort();
    await expect(
      runRipgrep({
        paths,
        params: { pattern: 'needle' },
        cwd: root,
        signal: controller.signal,
        filesystem: filesystem(),
      }),
    ).rejects.toThrow('Operation aborted');
  });
});
