import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath from 'node:path';
import { delimiter, dirname, join } from 'node:path';

import type { PoHeadlessExecutionContext, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import * as fileAccess from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { rgPath } from '@vscode/ripgrep';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHeadlessGrepTool, tagGrepResult } from '../src/services/grepTool';

const nodeHostCrypto = createNodePlatform().hostCrypto;
let directory = '';
let tool: PoHeadlessTool | undefined;

const originalPath = process.env.PATH;

beforeAll(() => {
  process.env.PATH = `${dirname(rgPath)}${delimiter}${originalPath ?? ''}`;
});

afterAll(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
});
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-grep-'));
  tool = undefined;
  tool = createHeadlessGrepTool(new NodeExecutionEnv({ cwd: directory }), hostPath, nodeHostCrypto, {
    kind: 'node',
    spawnExtendedProcess: createNodePlatform().spawnExtendedProcess,
    environment: process.env,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function execute(params: Record<string, unknown>): Promise<PoHeadlessToolResult> {
  if (!tool) throw new Error('grep was not registered');
  return tool.execute('call-1', params, undefined, undefined, { cwd: directory } as PoHeadlessExecutionContext);
}

function text(result: PoHeadlessToolResult): string {
  return result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

describe('hashline grep execution', () => {
  it('builds the tool under the name it claims', () => {
    expect(tool?.name).toBe('grep');
  });

  it('tags native-compatible matches and context lines', async () => {
    await mkdir(join(directory, 'src'));
    const bytes = Buffer.from('before\nNeedle here\nafter\n', 'utf8');
    await writeFile(join(directory, 'src', 'sample.ts'), bytes);

    const output = text(
      await tagGrepResult(
        {
          content: [{ type: 'text', text: 'sample.ts-1- before\nsample.ts:2: Needle here\nsample.ts-3- after' }],
        },
        { pattern: 'needle', path: 'src', literal: true, ignoreCase: true, context: 1 },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    );

    expect(output).toContain(`@file src/sample.ts#${computeFileTag(bytes, nodeHostCrypto)}`);
    expect(output).toMatch(/^   1#[a-z]{3}\|before$/mu);
    expect(output).toMatch(/^>> 2#[a-z]{3}\|Needle here$/mu);
    expect(output).toMatch(/^   3#[a-z]{3}\|after$/mu);
  });

  it('matches Pi path normalization during hashline post-processing', async () => {
    await mkdir(join(directory, 'space name'));
    await writeFile(join(directory, 'space name', 'sample.txt'), 'needle');

    const native = { content: [{ type: 'text' as const, text: 'sample.txt:1: needle' }] };
    const atPrefixed = text(
      await tagGrepResult(
        native,
        { pattern: 'needle', path: '@space name', literal: true },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    );
    const unicodeSpace = text(
      await tagGrepResult(
        native,
        { pattern: 'needle', path: 'space\u00a0name', literal: true },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    );

    expect(atPrefixed).toMatch(/^@file space name\/sample\.txt#[A-Za-z0-9_-]{8}$/mu);
    expect(unicodeSpace).toMatch(/^@file space name\/sample\.txt#[A-Za-z0-9_-]{8}$/mu);
  });

  it('tags only writable files while preserving native output for other matches', async () => {
    await writeFile(join(directory, 'writable.txt'), 'needle writable');
    await writeFile(join(directory, 'readonly.txt'), 'needle readonly');
    vi.spyOn(fileAccess, 'isWritableFile').mockImplementation(async (path) => path.endsWith('writable.txt'));

    const output = text(
      await tagGrepResult(
        { content: [{ type: 'text', text: 'writable.txt:1: needle writable\nreadonly.txt:1: needle readonly' }] },
        { pattern: 'needle', path: '.', literal: true },
        directory,
        undefined,
        new NodeExecutionEnv({ cwd: directory }),
        hostPath,
        nodeHostCrypto,
      ),
    );
    expect(output).toMatch(/^@file writable\.txt#[A-Za-z0-9_-]{8}$/mu);
    expect(output).toMatch(/^>> 1#[a-z]{3}\|needle writable$/mu);
    expect(output).toContain('readonly.txt:1: needle readonly');
    expect(output).not.toMatch(/^@file readonly\.txt#/mu);
  });

  it.each(['.', 'nested', 'nested/headless.txt'])('tags real headless ripgrep matches in %s', async (path) => {
    await mkdir(join(directory, 'nested'));
    const bytes = Buffer.from('before\nneedle\nafter\n');
    await writeFile(join(directory, 'nested', 'headless.txt'), bytes);
    const output = text(await execute({ pattern: 'needle', path, literal: true, context: 1 }));
    expect(output).toContain(`@file nested/headless.txt#${computeFileTag(bytes, nodeHostCrypto)}`);
    expect(output).toMatch(/^   1#[a-z]{3}\|before$/mu);
    expect(output).toMatch(/^>> 2#[a-z]{3}\|needle$/mu);
    expect(output).toMatch(/^   3#[a-z]{3}\|after$/mu);
  });

  it.each(['linked', 'linked/sample.txt', 'sample-link.txt'])(
    'follows explicit symlink targets in %s',
    async (path) => {
      await mkdir(join(directory, 'real'));
      await writeFile(join(directory, 'real', 'sample.txt'), 'needle');
      await symlink(join(directory, 'real'), join(directory, 'linked'));
      await symlink(join(directory, 'real', 'sample.txt'), join(directory, 'sample-link.txt'));
      const output = text(await execute({ pattern: 'needle', path, literal: true }));
      expect(output).toContain('@file');
      expect(output).toMatch(/^>> 1#[a-z]{3}\|needle$/mu);
    },
  );

  it('preserves Pi no-match behavior', async () => {
    await writeFile(join(directory, 'a.txt'), 'present');
    expect(text(await execute({ pattern: 'missing', path: '.', literal: true }))).toBe('No matches found');
  });

  it.each(['.', 'foo:42: bar.txt'])('resolves filenames containing grep delimiters in %s', async (path) => {
    await writeFile(join(directory, 'foo'), 'unrelated');
    const filename = 'foo:42: bar.txt';
    const bytes = Buffer.from('needle :42: content', 'utf8');
    await writeFile(join(directory, filename), bytes);

    const output = text(await execute({ pattern: 'needle', path, literal: true }));

    expect(output).toContain(`@file ${filename}#${computeFileTag(bytes, nodeHostCrypto)}`);
    expect(output).toMatch(/^>> 1#[a-z]{3}\|needle :42: content$/mu);
    expect(output).not.toMatch(/^@file foo#/mu);
  });
});

it('suggests a listable search root but skips links and never runs a substitute search', async () => {
  await mkdir(join(directory, 'source'));
  await symlink(join(directory, 'source'), join(directory, 'source-link'), 'dir');
  await expect(execute({ path: 'soucre', pattern: 'x' })).rejects.toMatchObject({
    code: 'not_found',
    message: expect.stringMatching(/Did you mean: .*source"[?]$/u),
  });
});
