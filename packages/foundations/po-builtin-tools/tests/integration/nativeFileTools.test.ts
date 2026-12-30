import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { applyHashlineEdits, parseFileHeader } from '@agimon-ai/po-hashline';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { withFileMutationQueue } from '@earendil-works/pi-coding-agent';
import { Effect, Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import {
  createServerWriteTool as createServerWriteToolWithHost,
  createServerLsTool,
  createServerFindTool,
} from '../../src/extensions/workspaces/sessions/(backend)/_lib/serverFileTools';

const platform = createNodePlatform();
const hostCrypto = platform.hostCrypto;
const invocation = { runExit: Effect.runPromiseExit };
const createServerWriteTool = (runtime: typeof invocation) =>
  createServerWriteToolWithHost(runtime, undefined, platform.path, hostCrypto);
const execution = (cwd: string) => ({ cwd }) as PoHeadlessExecutionContext;

describe('native UI file tools', () => {
  it('provides native write, find and ls without legacy renderers', () => {
    expect(
      [
        createServerWriteTool(invocation),
        createServerFindTool(invocation, path),
        createServerLsTool(invocation, path),
      ].map((tool) => tool.name),
    ).toEqual(['write', 'find', 'ls']);
    for (const tool of [
      createServerWriteTool(invocation),
      createServerFindTool(invocation, path),
      createServerLsTool(invocation, path),
    ]) {
      expect(tool.promptSnippet).toBeTruthy();
      expect(tool).not.toHaveProperty('renderCall');
      expect(tool).not.toHaveProperty('renderResult');
    }
  });

  it('uses each call cwd for parent and child sessions, including absolute paths', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'po-ui-parent-'));
    const child = await mkdtemp(path.join(tmpdir(), 'po-ui-child-'));
    try {
      const write = createServerWriteTool(invocation);
      await write.execute(
        'parent-write',
        { path: 'nested/example.txt', content: 'parent' },
        undefined,
        undefined,
        execution(parent),
      );
      await write.execute(
        'child-write',
        { path: 'nested/example.txt', content: 'child' },
        undefined,
        undefined,
        execution(child),
      );
      expect(await readFile(path.join(parent, 'nested/example.txt'), 'utf8')).toBe('parent');
      expect(await readFile(path.join(child, 'nested/example.txt'), 'utf8')).toBe('child');
      await write.execute(
        'absolute',
        { path: path.join(child, 'absolute.txt'), content: 'absolute' },
        undefined,
        undefined,
        execution(parent),
      );
      expect(await readFile(path.join(child, 'absolute.txt'), 'utf8')).toBe('absolute');
      const listed = await createServerLsTool(invocation, path).execute(
        'ls',
        { path: 'nested' },
        undefined,
        undefined,
        execution(child),
      );
      expect(listed.content).toEqual([{ type: 'text', text: 'example.txt' }]);
      const found = await createServerFindTool(invocation, path).execute(
        'find',
        { pattern: '*.txt' },
        undefined,
        undefined,
        execution(child),
      );
      expect(JSON.stringify(found.content)).toContain('nested/example.txt');
      expect(JSON.stringify(found.content)).toContain('absolute.txt');
    } finally {
      await Promise.all([rm(parent, { recursive: true, force: true }), rm(child, { recursive: true, force: true })]);
    }
  });

  it('returns the written tag and anchors so edit can follow without a read', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-ui-hashline-'));
    try {
      const content = 'one\r\ntwo\r\n';
      const result = await createServerWriteTool(invocation).execute(
        'write',
        { path: 'nested/file.txt', content },
        undefined,
        undefined,
        execution(cwd),
      );
      const part = result.content.at(-1);
      const lines = (part?.type === 'text' ? part.text : '').split('\n');
      expect(lines[0]).toContain('nested/file.txt');
      expect(lines.map(parseFileHeader).find(Boolean)).toEqual({
        path: 'nested/file.txt',
        tag: computeFileTag(await readFile(path.join(cwd, 'nested/file.txt')), hostCrypto),
      });
      const two = lines.find((line) => line.startsWith('2#'))?.split('|')[0] ?? '';
      expect(applyHashlineEdits(content, [{ from: two, to: two, content: 'TWO' }]).content).toBe('one\nTWO\n');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  it('queues writes through a symlink behind real-path mutations and skips aborted waiters', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-builtin-queue-'));
    try {
      const target = path.join(cwd, 'target.txt');
      await writeFile(target, 'initial');
      await symlink(target, path.join(cwd, 'alias.txt'));
      const tool = createServerWriteTool(invocation);
      const controller = new AbortController();
      const write = (content: string, signal?: AbortSignal) =>
        tool.execute(content, { path: 'alias.txt', content }, signal, undefined, execution(cwd));
      const [first, cancelled] = await withFileMutationQueue(target, async () => {
        const writes = [write('first'), write('cancelled', controller.signal)] as const;
        await new Promise((resolve) => setImmediate(resolve));
        expect(await readFile(target, 'utf8')).toBe('initial');
        controller.abort();
        return writes;
      });
      await expect(cancelled).rejects.toThrow('Operation aborted');
      await first;
      expect(await readFile(target, 'utf8')).toBe('first');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('honors an already aborted native execution', async () => {
    await expect(
      createServerWriteTool(invocation).execute(
        'aborted',
        { path: 'never-created.txt', content: 'no' },
        AbortSignal.abort(),
        undefined,
        execution(tmpdir()),
      ),
    ).rejects.toThrow('aborted');
  });
});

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

it('runs the mounted tools with borrowed spans and unchanged native outcomes', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'po-builtin-mounted-'));
  const hub = await PoServerScope.open('host');
  try {
    await hub.serve({
      host: { scope: 'host', context: { cwd } } as PoServerHostService,
      platform: { ...createNodePlatform(), telemetry },
    });
    const session = await PoServerScope.open('session', hub);
    const tools = new Map<string, PoHeadlessTool>();
    await session.bind(PoHeadlessHost, {
      registerTool(tool: PoHeadlessTool) {
        tools.set(tool.name, tool);
        return { dispose: () => void tools.delete(tool.name) };
      },
    } as PoHeadlessHostService);
    await session.install([serverPlugin]);
    const run = (name: string, params: Record<string, unknown>, signal?: AbortSignal) =>
      tools.get(name)!.execute(name, params, signal, undefined, execution(cwd));
    const members = new Map<string, PoHeadlessTool>();
    const unbind = await session.bind(PO_CODEMODE_FILES_CONTRACT, {
      register(source: string, tool: PoHeadlessTool, guidance?: string) {
        expect(guidance).toEqual(tool.name === 'write' ? expect.stringContaining('full replacements') : undefined);
        expect(source).toBe('@agimon-ai/po-builtin-tools');
        members.set(tool.name, tool);
        return { dispose: () => void members.delete(tool.name) };
      },
    });
    expect([...members.keys()].sort()).toEqual(['find', 'ls', 'write']);
    for (const [name, member] of members) {
      // The host wraps direct execution in a generation lease.
      expect(member.execute).toEqual(expect.any(Function));
      expect(member.parameters).toBe(tools.get(name)?.parameters);
    }
    await unbind();
    expect(members.size).toBe(0);
    await run('write', { path: 'private.txt', content: 'private payload' });
    expect(await readFile(path.join(cwd, 'private.txt'), 'utf8')).toBe('private payload');
    for (const [name, params] of [
      ['find', { pattern: '*.txt' }],
      ['ls', { path: '.' }],
    ] as const) {
      expect((await run(name, params)).content).toEqual([{ type: 'text', text: 'private.txt' }]);
    }
    for (const name of ['find', 'ls', 'write']) {
      const span = spans.find((span) => span.name === `po_builtin_tools.${name}`);
      expect(span?.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
      expect([...span!.attributes]).toEqual([]);
    }
    for (const [name, params] of [
      ['find', { pattern: '*.txt' }],
      ['ls', { path: '.' }],
      ['write', { path: 'never-created.txt', content: 'private payload' }],
    ] as const) {
      const cancelled = AbortSignal.abort();
      await expect(run(name, params, cancelled)).rejects.toBe(cancelled.reason);
    }
    await expect(readFile(path.join(cwd, 'never-created.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(run('ls', { path: 'private-missing' })).rejects.toThrow('Path not found:');
    await expect(run('find', { pattern: '*.txt', path: 'private-missing' })).rejects.toThrow('Path not found:');
    await expect(run('write', { path: '.', content: 'private payload' })).rejects.toMatchObject({ code: 'EISDIR' });
    for (const name of ['find', 'ls', 'write']) {
      const span = spans.findLast((span) => span.name === `po_builtin_tools.${name}`);
      expect(span?.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
      expect([...span!.attributes]).toEqual([]);
    }
  } finally {
    await hub.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
  expect(flush).not.toHaveBeenCalled();
});
