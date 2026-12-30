import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath from 'node:path';
import { join } from 'node:path';

import { FileError } from '@agimon-ai/po-core/platform';
import { hashLine } from '@agimon-ai/po-hashline';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import * as fileAccess from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import type { AgentToolResult } from '@earendil-works/pi-coding-agent';
import { Cause, Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';

import { createHeadlessReadTool } from '../src/services/readTool';
import { assertNotAborted, createTaggedReadResult, isImageRead, readProgram } from '../src/services/readTool';

const nodeHostCrypto = createNodePlatform().hostCrypto;

interface CapturedTool {
  readonly name: string;
  readonly parameters: unknown;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: unknown,
  ): Promise<AgentToolResult<unknown>>;
}

let directory = '';
let tool: CapturedTool | undefined;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-read-'));
  tool = undefined;
  tool = createHeadlessReadTool(
    new NodeExecutionEnv({ cwd: directory }),
    hostPath,
    nodeHostCrypto,
  ) as unknown as CapturedTool;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function execute(params: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolResult<unknown>> {
  if (!tool) throw new Error('Read tool was not registered');
  return tool.execute('call-1', params, signal, undefined, {
    cwd: directory,
    model: undefined,
  });
}

function text(result: AgentToolResult<unknown>): string {
  return result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

describe('hashline read tool', () => {
  it('registers the live read tool', () => {
    expect(tool?.name).toBe('read');
    expect(tool?.parameters).toBeDefined();
  });

  it('reads exact-byte tagged text with a final empty anchor and continuation hint', async () => {
    const path = join(directory, 'sample.txt');
    const bytes = Buffer.from('\ufefffirst\r\nsecond\r\n', 'utf8');
    await writeFile(path, bytes);

    const output = text(await execute({ path: 'sample.txt', limit: 2 }));
    expect(output.match(/^@file /gmu)).toHaveLength(1);
    expect(output).toContain(`@file sample.txt#${computeFileTag(bytes, nodeHostCrypto)}`);
    expect(output).toMatch(/^1#[a-z]{3}\|first$/mu);
    expect(output).toMatch(/^2#[a-z]{3}\|second$/mu);
    expect(output).not.toContain('\r');
    expect(output).toContain('1 more lines in file. Use offset=3');

    expect(text(await execute({ path: 'sample.txt', offset: 3 }))).toMatch(/^3#zyb\|$/mu);
  });

  it.each(['large.txt', 'large.png'])('refuses a 9 MiB file before rendering, even with limit 1 (%s)', async (path) => {
    await writeFile(join(directory, path), Buffer.alloc(9 * 1024 * 1024, 0x78));
    await expect(execute({ path, limit: 1 })).rejects.toThrow(
      'File is over 8 MiB, hashline read refuses; use runner log tools for logs.',
    );
  });

  it('accepts exactly 8 MiB and hashes the exact bytes', async () => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 0x78);
    bytes.write('first\n');
    await writeFile(join(directory, 'boundary.txt'), bytes);
    const output = text(await execute({ path: 'boundary.txt', limit: 1 }));
    expect(output).toContain(`@file boundary.txt#${computeFileTag(bytes, nodeHostCrypto)}`);
    expect(output).toContain(`1#${hashLine('first')}|first`);
  });

  it('preserves the full-line anchor when compacting one oversized line', async () => {
    const source = 'x'.repeat(60 * 1024);
    await writeFile(join(directory, 'large.txt'), source);

    const output = text(await execute({ path: 'large.txt' }));
    expect(output).toMatch(/^@file large\.txt#[A-Za-z0-9_-]{8}$/mu);
    expect(output).toMatch(/^1#[a-z]{3}\|.*\[truncated\]$/mu);
    expect(output).toContain('shown compactly. Their anchors hash the full original lines');
    expect(output).not.toContain('Use offset=1');
    expect(/^1#([a-z]{3})\|/mu.exec(output)?.[1]).toBe(hashLine(source));
  });

  it('retains line-limit truncation details and rejects offsets past the end', () => {
    const manyLines = Array.from({ length: 2100 }, () => 'x').join('\n');
    const result = createTaggedReadResult(Buffer.from(manyLines), 'many.txt', { path: 'many.txt' }, nodeHostCrypto);
    expect(result.details?.truncation?.truncatedBy).toBe('lines');
    expect(result.content[0].text).toContain('Use offset=');
    expect(() =>
      createTaggedReadResult(Buffer.from('one'), 'a.ts', { path: 'a.ts', offset: 2 }, nodeHostCrypto),
    ).toThrow('beyond end of file');
  });

  it('retains native image read attachments', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await writeFile(join(directory, 'pixel.png'), png);

    const result = await execute({ path: 'pixel.png' });
    expect(text(result)).toContain('Read image file');
    expect(result.content.some((part) => part.type === 'image')).toBe(true);
  });

  it('returns native Pi text without hashes when the file is not writable', async () => {
    await writeFile(join(directory, 'readonly.ts'), 'const answer = 42;\n');
    vi.spyOn(fileAccess, 'isWritableFile').mockResolvedValueOnce(false);

    const output = text(await execute({ path: 'readonly.ts' }));
    expect(output).toContain('const answer = 42;');
    expect(output).not.toContain('@file');
    expect(output).not.toMatch(/^\d+#[a-z]{3}\|/mu);
  });

  it('matches Pi path normalization for at-prefixed, literal-at, Unicode-space, and tilde paths', async () => {
    await mkdir(join(directory, '~'), { recursive: true });
    await mkdir(join(directory, 'space name'), { recursive: true });
    await writeFile(join(directory, 'note.txt'), 'normalized');
    await writeFile(join(directory, '@note.txt'), 'one');
    await writeFile(join(directory, 'space name', 'note.txt'), 'spaced');
    await writeFile(join(directory, '~', 'note.txt'), 'two');

    expect(text(await execute({ path: '@note.txt' }))).toMatch(/^@file note\.txt#[A-Za-z0-9_-]{8}$/mu);
    expect(text(await execute({ path: './@note.txt' }))).toMatch(/^@file @note\.txt#[A-Za-z0-9_-]{8}$/mu);
    expect(text(await execute({ path: 'space\u00a0name/note.txt' }))).toMatch(
      /^@file space name\/note\.txt#[A-Za-z0-9_-]{8}$/mu,
    );
    expect(text(await execute({ path: './~/note.txt' }))).toMatch(/^@file \.\/~\/note\.txt#[A-Za-z0-9_-]{8}$/mu);
  });

  it('fails closed on invalid UTF-8 and honors cancellation', async () => {
    await writeFile(join(directory, 'binary.txt'), Buffer.from([0x80, 0x0a, 0x74, 0x77, 0x6f]));
    await expect(execute({ path: 'binary.txt' })).rejects.toThrow('not valid UTF-8');

    const controller = new AbortController();
    controller.abort();
    expect(() => assertNotAborted(controller.signal)).toThrow('Operation aborted');
    expect(() => assertNotAborted(undefined)).not.toThrow();
    await expect(execute({ path: 'binary.txt' }, controller.signal)).rejects.toThrow('Operation aborted');
  });

  it('interrupts the read program without waiting for a pending host check', async () => {
    await writeFile(join(directory, 'pending.txt'), 'text');
    const controller = new AbortController();
    let finish!: (value: boolean) => void;
    const check = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(fileAccess, 'isWritableFile').mockImplementationOnce(() => {
      controller.abort();
      return check;
    });
    const program = readProgram(
      { path: 'pending.txt' },
      directory,
      new NodeExecutionEnv({ cwd: directory }),
      hostPath,
      nodeHostCrypto,
    );
    const exit = await Effect.runPromiseExit(program, { signal: controller.signal });
    finish(true);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });

  it('does not render a snapshot after cancellation during the writability check', async () => {
    await writeFile(join(directory, 'cancel.txt'), 'text');
    const controller = new AbortController();
    vi.spyOn(fileAccess, 'isWritableFile').mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
    await expect(execute({ path: 'cancel.txt' }, controller.signal)).rejects.toThrow('Operation aborted');
  });

  it('recognizes both native image result shapes', () => {
    expect(isImageRead([{ type: 'image' }])).toBe(true);
    expect(isImageRead([{ type: 'text', text: 'Read image file [image/png]' }])).toBe(true);
    expect(isImageRead([{ type: 'text', text: 'ordinary text' }])).toBe(false);
  });
});

it('counts skipped UTF-8 lines and decimal anchor widths after truncating', () => {
  const bytes = Buffer.from('hello world 🌐\n'.repeat(50000));
  const result = createTaggedReadResult(bytes, 'test', { path: 'test' }, nodeHostCrypto);
  expect(result.details?.truncation).toMatchObject({
    truncatedBy: 'lines',
    totalLines: 50002,
    totalBytes: 1338924,
    outputLines: 2000,
    outputBytes: 50886,
  });
  expect(result.content[0]?.text).toContain('Use offset=2000 to continue.');
});

it('suggests readable siblings without substituting a spelling variant', async () => {
  await writeFile(join(directory, 'sample’s.txt'), 'private');
  await mkdir(join(directory, 'sample-hidden'));
  await expect(execute({ path: "sample's.txt" })).rejects.toMatchObject({
    code: 'not_found',
    message: expect.stringMatching(/Did you mean: .*sample’s.txt"[?]$/u),
  });
});

it('omits denied siblings and does not enumerate on a denied request', async () => {
  const fs = new NodeExecutionEnv({ cwd: directory });
  await writeFile(join(directory, 'sample-private.txt'), 'private');
  await writeFile(join(directory, 'sample-public.txt'), 'public');
  const open = fs.openBinaryReader.bind(fs);
  const denied = new FileError({ code: 'permission_denied', message: 'Access denied' });
  vi.spyOn(fs, 'openBinaryReader').mockImplementation(async (path, options, context) =>
    path.endsWith('private.txt') ? { ok: false, error: denied } : open(path, options, context),
  );
  const list = vi.spyOn(fs, 'listDir');
  tool = createHeadlessReadTool(fs, hostPath, nodeHostCrypto) as unknown as CapturedTool;
  await expect(execute({ path: 'sample-private.txt' })).rejects.toBe(denied);
  expect(list).not.toHaveBeenCalled();
  await expect(execute({ path: 'sample.txt' })).rejects.toMatchObject({
    code: 'not_found',
    lookupHint: ' Did you mean: ' + JSON.stringify(join(directory, 'sample-public.txt')) + '?',
  });
});
