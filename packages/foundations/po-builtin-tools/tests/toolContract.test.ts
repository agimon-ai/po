import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  createServerFindTool,
  createServerLsTool,
  createServerWriteTool,
} from '../src/extensions/workspaces/sessions/(backend)/_lib/serverFileTools';

const platform = createNodePlatform();
const invocation = { runExit: Effect.runPromiseExit };

describe('builtin file tool contracts', () => {
  it('passes assertToolContract for write', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-write-contract-'));
    try {
      const content = [
        ...Array.from({ length: 1200 }, (_, i) => `line ${i + 1}: ${'w'.repeat(80)}`),
        'END_OF_WRITE_MARKER',
      ].join('\n');
      const tool = createServerWriteTool(invocation, undefined, platform.path, platform.hostCrypto);
      expect(tool.name).toBe('write');
      const context = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      await assertToolContract(tool, {
        context,
        oversized: {
          args: { path: 'large.txt', content },
          modelBudgetChars: 60 * 1024,
          fullMarker: 'END_OF_WRITE_MARKER',
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('passes assertToolContract for ls', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-ls-contract-'));
    try {
      await Promise.all(
        Array.from({ length: 700 }, (_, i) =>
          writeFile(path.join(cwd, `file-${String(i).padStart(4, '0')}-${'a'.repeat(80)}.txt`), ''),
        ),
      );
      await writeFile(path.join(cwd, 'zzz-last-ls-marker.txt'), '');
      const tool = createServerLsTool(invocation, path, () => createNodePlatform().env(cwd));
      expect(tool.name).toBe('ls');
      const context = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      await assertToolContract(tool, {
        context,
        oversized: {
          args: { path: '.' },
          modelBudgetChars: 60 * 1024,
          fullMarker: 'zzz-last-ls-marker.txt',
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('passes assertToolContract for find', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-find-contract-'));
    try {
      await Promise.all(
        Array.from({ length: 1100 }, (_, i) =>
          writeFile(path.join(cwd, `item-${String(i).padStart(4, '0')}-${'b'.repeat(60)}.txt`), ''),
        ),
      );
      await writeFile(path.join(cwd, 'zzz-last-find-marker.txt'), '');
      const tool = createServerFindTool(invocation, path, () => createNodePlatform().env(cwd));
      expect(tool.name).toBe('find');
      const context = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      await assertToolContract(tool, {
        context,
        oversized: {
          args: { pattern: '*.txt', path: '.' },
          modelBudgetChars: 60 * 1024,
          fullMarker: 'zzz-last-find-marker.txt',
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('honors explicit paging and directory rules for code-mode ls and find', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-cm-listing-'));
    try {
      const emptyDir = path.join(cwd, 'empty');
      const subDir = path.join(cwd, 'src');
      const nmDir = path.join(cwd, 'node_modules');
      const dotDir = path.join(cwd, '.hidden');
      await Promise.all([mkdir(emptyDir), mkdir(subDir), mkdir(nmDir), mkdir(dotDir)]);
      await Promise.all([
        writeFile(path.join(subDir, 'alpha.ts'), 'a'),
        writeFile(path.join(subDir, 'beta.ts'), 'b'),
        writeFile(path.join(nmDir, 'dep.ts'), 'c'),
        writeFile(path.join(dotDir, 'secret.ts'), 'd'),
      ]);
      const base = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;
      const cm = codemodeToolContext(base);
      const resolveFileSystem = () => createNodePlatform().env(cwd);
      const ls = createServerLsTool(invocation, path, resolveFileSystem);
      const find = createServerFindTool(invocation, path, resolveFileSystem);

      const emptyLs = await ls.execute('cm-ls-empty', { path: 'empty' }, undefined, undefined, cm);
      expect(emptyLs.content).toEqual([{ type: 'text', text: '(empty directory)' }]);

      const limitedLs = await ls.execute('cm-ls-limit', { limit: 1 }, undefined, undefined, cm);
      expect(limitedLs.content[0]?.type === 'text' ? limitedLs.content[0].text : '').toContain(
        '1 entries limit reached',
      );
      expect((limitedLs.details as { limitReached?: boolean })?.limitReached).toBe(true);

      const emptyFind = await find.execute('cm-find-none', { pattern: '*.nope' }, undefined, undefined, cm);
      expect(emptyFind.content).toEqual([{ type: 'text', text: 'No files found matching pattern' }]);

      const slashFind = await find.execute(
        'cm-find-slash',
        { pattern: 'src/*.ts', limit: 1 },
        undefined,
        undefined,
        cm,
      );
      const slashText = slashFind.content[0]?.type === 'text' ? slashFind.content[0].text : '';
      expect(slashText).toContain('src/alpha.ts');
      expect(slashText).toContain('1 results limit reached');
      expect(slashText).not.toContain('node_modules');
      expect(slashText).not.toContain('.hidden');

      const anchoredFind = await find.execute('cm-find-anchored', { pattern: '**/*.ts' }, undefined, undefined, cm);
      const anchoredText = anchoredFind.content[0]?.type === 'text' ? anchoredFind.content[0].text : '';
      expect(anchoredText).toContain('src/alpha.ts');
      expect(anchoredText).toContain('src/beta.ts');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('caps code-mode write output at 2 MiB (1 MiB when bounded) with details.truncation', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-write-cap-'));
    try {
      const content = Array.from({ length: 2400 }, () => 'w'.repeat(1000)).join('\n');
      const tool = createServerWriteTool(invocation, undefined, platform.path, platform.hostCrypto);
      const base = { cwd, repoRoot: cwd } as PoHeadlessExecutionContext;

      const codemode = await tool.execute(
        'cm',
        { path: 'huge.txt', content },
        undefined,
        undefined,
        codemodeToolContext(base),
      );
      const cmText = codemode.content[0]?.type === 'text' ? codemode.content[0].text : '';
      expect(Buffer.byteLength(cmText, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024 + 1024);
      expect(Buffer.byteLength(cmText, 'utf8')).toBeGreaterThan(1.5 * 1024 * 1024);
      expect((codemode.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated).toBe(true);

      const bounded = await tool.execute(
        'cm-bounded',
        { path: 'huge.txt', content },
        undefined,
        undefined,
        codemodeToolContext({ ...base, caller: 'child' }),
      );
      const boundedText = bounded.content[0]?.type === 'text' ? bounded.content[0].text : '';
      expect(Buffer.byteLength(boundedText, 'utf8')).toBeLessThanOrEqual(1 * 1024 * 1024 + 1024);
      expect(Buffer.byteLength(boundedText, 'utf8')).toBeGreaterThan(512 * 1024);
      expect((bounded.details as { truncation?: { truncated?: boolean } })?.truncation?.truncated).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
