import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { hashLine } from '@agimon-ai/po-hashline';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';

const hostCrypto = createNodePlatform().hostCrypto;
const spans: Tracer.Span[] = [];
const flush = vi.fn(async () => undefined);
const telemetry = {
  tracer: Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  }),
  logger: Logger.make(() => undefined),
  endpointSource: 'none' as const,
  flush,
};

const scopes: PoServerScope[] = [];
let directory: string;

beforeEach(async () => {
  spans.length = 0;
  directory = await mkdtemp(join(tmpdir(), 'po-edit-headless-'));
});

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  await rm(directory, { recursive: true, force: true });
});

/** A session scope below a host scope that binds the filesystem; the plugin is installed on the session. */
async function install(host: PoHeadlessHostService): Promise<PoServerScope> {
  const hub = await PoServerScope.open('host');
  scopes.push(hub);
  await hub.serve({
    host: { scope: 'host', context: { cwd: directory } } as PoServerHostService,
    platform: { ...createNodePlatform(), telemetry },
  });
  const session = await PoServerScope.open('session', hub);
  await session.bind(PoHeadlessHost, host);
  await session.install([serverPlugin]);
  return session;
}

function execution(): PoHeadlessExecutionContext {
  return { cwd: directory } as unknown as PoHeadlessExecutionContext;
}

describe('edit server plugin', () => {
  it('follows the optional files registry for the session lifetime', async () => {
    const registerTool = vi.fn((_tool: PoHeadlessTool) => ({ dispose: vi.fn() }));
    const session = await install({ registerTool } as unknown as PoHeadlessHostService);
    const direct = registerTool.mock.calls[0]![0];
    const dispose = vi.fn();
    const register = vi.fn(() => ({ dispose }));
    const unbind = await session.bind(PO_CODEMODE_FILES_CONTRACT, { register });
    expect(register).toHaveBeenCalledExactlyOnceWith(
      '@agimon-ai/po-edit',
      expect.objectContaining({
        name: direct.name,
        parameters: direct.parameters,
        // The host wraps direct execution in a generation lease.
        execute: expect.any(Function),
      }),
      expect.stringContaining('inclusive hashline anchors'),
    );
    await unbind();
    expect(dispose).toHaveBeenCalledOnce();
    await session.bind(PO_CODEMODE_FILES_CONTRACT, { register });
    expect(register).toHaveBeenCalledTimes(2);
    await session.dispose();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('registers the headless edit tool and applies an anchored edit', async () => {
    const dispose = vi.fn();
    let tool: PoHeadlessTool | undefined;
    const registerTool = vi.fn((registered: PoHeadlessTool) => {
      tool = registered;
      return { dispose };
    });
    const host = { registerTool } as unknown as PoHeadlessHostService;
    const session = await install(host);

    expect(registerTool).toHaveBeenCalledOnce();
    expect(tool?.name).toBe('edit');
    if (!tool) throw new Error('Edit headless tool was not registered');

    const original = 'one\ntwo\n';
    await writeFile(join(directory, 'sample.txt'), original);
    const params = {
      path: 'sample.txt',
      hash: computeFileTag(Buffer.from(original), hostCrypto),
      edits: [{ from: `2#${hashLine('two')}`, to: `2#${hashLine('two')}`, content: 'TWO' }],
    };
    const [result, stale] = await Promise.all([
      tool.execute('edit-1', params, undefined, undefined, execution()),
      tool.execute('stale', params, undefined, undefined, execution()),
    ]);

    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Edited sample.txt') });
    expect(await readFile(join(directory, 'sample.txt'), 'utf8')).toBe('one\nTWO\n');
    const operation = spans.findLast((span) => span.name === 'po_edit.edit');
    expect(operation?.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
    expect([...operation!.attributes]).toEqual([]);
    expect(flush).not.toHaveBeenCalled();
    expect(stale).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('Stale file hash') }],
    });
    expect(await readFile(join(directory, 'sample.txt'), 'utf8')).toBe('one\nTWO\n');
    expect(spans.filter((span) => span.name === 'po_edit.edit')).toHaveLength(2);
    const cancelled = AbortSignal.abort();
    await expect(tool.execute('aborted', params, cancelled, undefined, execution())).rejects.toBe(cancelled.reason);
    expect(spans.filter((span) => span.name === 'po_edit.edit')).toHaveLength(2);
    expect(await readFile(join(directory, 'sample.txt'), 'utf8')).toBe('one\nTWO\n');
    await session.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
