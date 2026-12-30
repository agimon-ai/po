import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath from 'node:path';
import { join } from 'node:path';

import type { PoHeadlessExecutionContext, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHeadlessGrepTool } from '../../../src/services/grepTool';

// The shared grep tool, run with the edge forms of its host seams and no ripgrep process at all.
vi.mock('../../../src/services/ripgrep', async () => await import('../../../src/services/ripgrep/index.edge'));
vi.mock('../../../src/services/grepHost', async () => await import('../../../src/services/grepHost/index.edge'));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: () => {
    throw new Error('the edge form must not spawn ripgrep');
  },
}));

let directory = '';

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-grep-edge-tool-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function grep(params: Record<string, unknown>, signal?: AbortSignal): Promise<PoHeadlessToolResult> {
  const tool = createHeadlessGrepTool(
    new NodeExecutionEnv({ cwd: directory }),
    hostPath,
    createNodePlatform().hostCrypto,
  );
  return tool.execute('call-1', params as never, signal, undefined, { cwd: directory } as PoHeadlessExecutionContext);
}

const text = (result: PoHeadlessToolResult): string =>
  result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');

describe('grep tool with the edge hosts', () => {
  it('tags matches and context with the file tag and line anchors', async () => {
    await mkdir(join(directory, 'src'));
    const bytes = Buffer.from('before\nNeedle here\nafter\n', 'utf8');
    await writeFile(join(directory, 'src', 'sample.ts'), bytes);

    const output = text(await grep({ pattern: 'needle', path: 'src', ignoreCase: true, context: 1 }));

    expect(output).toContain(`@file src/sample.ts#${computeFileTag(bytes, createNodePlatform().hostCrypto)}`);
    expect(output).toMatch(/^   1#[a-z]{3}\|before$/mu);
    expect(output).toMatch(/^>> 2#[a-z]{3}\|Needle here$/mu);
    expect(output).toMatch(/^   3#[a-z]{3}\|after$/mu);
  });

  it('searches a single file and honors the glob for a directory', async () => {
    await writeFile(join(directory, 'a.md'), 'needle md\n');
    await writeFile(join(directory, 'a.ts'), 'needle ts\n');

    const filtered = text(await grep({ pattern: 'needle', glob: '*.md' }));
    expect(filtered).toContain('needle md');
    expect(filtered).not.toContain('needle ts');

    expect(text(await grep({ pattern: 'needle', path: 'a.ts' }))).toContain('needle ts');
  });

  it('keeps the limit notice after the tagged rows', async () => {
    await writeFile(join(directory, 'a.txt'), 'needle 1\nneedle 2\nneedle 3\n');

    const output = text(await grep({ pattern: 'needle', limit: 2 }));

    expect(output).toMatch(/^>> 1#[a-z]{3}\|needle 1$/mu);
    expect(output).toMatch(/^>> 2#[a-z]{3}\|needle 2$/mu);
    expect(output).not.toContain('needle 3');
    expect(output).toContain('[Match limit of 2 reached; narrow the pattern or raise the limit]');
  });

  it('reports no matches plainly', async () => {
    await writeFile(join(directory, 'a.txt'), 'nothing\n');
    expect(text(await grep({ pattern: 'needle' }))).toBe('No matches found');
  });

  it('keeps a notice for an unread file even when nothing else matched', async () => {
    await writeFile(join(directory, 'huge.txt'), 'x'.repeat(8 * 1024 * 1024 + 1));
    expect(text(await grep({ pattern: 'needle' }))).toContain('Not searched, over 8.0MB');
  });

  it('rejects when cancelled', async () => {
    await writeFile(join(directory, 'a.txt'), 'needle\n');
    const controller = new AbortController();
    controller.abort();
    await expect(grep({ pattern: 'needle' }, controller.signal)).rejects.toThrow('Operation aborted');
  });
});
