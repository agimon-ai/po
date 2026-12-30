import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname } from 'node:path';
import { join } from 'node:path';

import { PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { rgPath } from '@vscode/ripgrep';
import { Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';

const originalPath = process.env.PATH;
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
  process.env.PATH = `${dirname(rgPath)}${delimiter}${originalPath ?? ''}`;
  spans.length = 0;
  directory = await mkdtemp(join(tmpdir(), 'po-grep-headless-'));
});

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  await rm(directory, { recursive: true, force: true });
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
});

/** A session scope below a host scope that binds the filesystem; the plugin is installed on the session. */
async function install(host: PoHeadlessHostService): Promise<PoServerScope> {
  const hub = await PoServerScope.open('host');
  scopes.push(hub);
  await hub.serve({
    host: { scope: 'host', context: { cwd: directory } } as PoServerHostService,
    platform: (() => {
      const nodePlatform = createNodePlatform();
      return {
        ...nodePlatform,
        hostRuntime: {
          kind: 'node',
          spawnExtendedProcess: nodePlatform.spawnExtendedProcess,
          environment: process.env,
        },
        telemetry,
      };
    })(),
  });
  const session = await PoServerScope.open('session', hub);
  await session.bind(PoHeadlessHost, host);
  await session.install([serverPlugin]);
  return session;
}

function execution(): PoHeadlessExecutionContext {
  return { cwd: directory } as unknown as PoHeadlessExecutionContext;
}

describe('grep server plugin', () => {
  it('follows the optional files registry for the session lifetime', async () => {
    const registerTool = vi.fn((_tool: PoHeadlessTool) => ({ dispose: vi.fn() }));
    const session = await install({ registerTool } as unknown as PoHeadlessHostService);
    const direct = registerTool.mock.calls[0]![0];
    const dispose = vi.fn();
    const register = vi.fn(() => ({ dispose }));
    const unbind = await session.bind(PO_CODEMODE_FILES_CONTRACT, { register });
    expect(register).toHaveBeenCalledExactlyOnceWith(
      '@agimon-ai/po-grep',
      expect.objectContaining({
        name: direct.name,
        parameters: direct.parameters,
        // The host wraps direct execution in a generation lease.
        execute: expect.any(Function),
      }),
    );
    await unbind();
    expect(dispose).toHaveBeenCalledOnce();
    await session.bind(PO_CODEMODE_FILES_CONTRACT, { register });
    expect(register).toHaveBeenCalledTimes(2);
    await session.dispose();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('registers the headless grep tool and returns a native match', async () => {
    const dispose = vi.fn();
    let tool: PoHeadlessTool | undefined;
    const registerTool = vi.fn((registered: PoHeadlessTool) => {
      tool = registered;
      return { dispose };
    });
    const host = { registerTool } as unknown as PoHeadlessHostService;
    const session = await install(host);

    expect(registerTool).toHaveBeenCalledOnce();
    expect(tool?.name).toBe('grep');
    if (!tool) throw new Error('Grep headless tool was not registered');

    const bytes = Buffer.from('before\nneedle here\nafter\n');
    await writeFile(join(directory, 'sample.txt'), bytes);
    const result = await tool.execute(
      'grep-1',
      { pattern: 'needle', path: 'sample.txt', literal: true },
      undefined,
      undefined,
      execution(),
    );

    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    expect(text).toContain(`@file sample.txt#${computeFileTag(bytes, createNodePlatform().hostCrypto)}`);
    expect(text).toMatch(/^>> 2#[a-z]{3}\|needle here$/mu);
    const operation = spans.findLast((span) => span.name === 'po_grep.grep');
    expect(operation?.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
    expect([...operation!.attributes]).toEqual([]);
    expect(flush).not.toHaveBeenCalled();
    await session.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('executes a headless search with no matches', async () => {
    const dispose = vi.fn();
    let tool: PoHeadlessTool | undefined;
    const registerTool = vi.fn((registered: PoHeadlessTool) => {
      tool = registered;
      return { dispose };
    });
    const session = await install({ registerTool } as unknown as PoHeadlessHostService);
    if (!tool) throw new Error('Grep headless tool was not registered');

    await writeFile(join(directory, 'sample.txt'), 'present\n');
    const result = await tool.execute(
      'grep-2',
      { pattern: 'missing', path: 'sample.txt' },
      undefined,
      undefined,
      execution(),
    );

    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    expect(text).toBe('No matches found');
    await session.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('forwards optional search controls and enforces the native match limit', async () => {
    const dispose = vi.fn();
    let tool: PoHeadlessTool | undefined;
    const registerTool = vi.fn((registered: PoHeadlessTool) => {
      tool = registered;
      return { dispose };
    });
    const session = await install({ registerTool } as unknown as PoHeadlessHostService);
    if (!tool) throw new Error('Grep headless tool was not registered');

    await writeFile(join(directory, 'sample.txt'), 'needle one\nother\nneedle two\n');
    const result = await tool.execute(
      'grep-3',
      {
        pattern: 'needle',
        path: '.',
        glob: '*.txt',
        ignoreCase: true,
        literal: true,
        context: 1,
        limit: 1,
      },
      undefined,
      undefined,
      execution(),
    );

    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    expect(text).toMatch(/^@file sample\.txt#[A-Za-z0-9_-]{8}$/mu);
    expect(text).toMatch(/^>> 1#[a-z]{3}\|needle one$/mu);
    expect(text).toMatch(/^   2#[a-z]{3}\|other$/mu);
    expect(text).not.toContain('needle two');
    await session.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
