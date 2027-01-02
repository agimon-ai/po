import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LiveDoc, MemoryStorage, UsageDoc, type ConversationId } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { createHistoryOwnership } from '@agimon-ai/po-host-node';
import { createNodePlatform, nodeSpawnProcess } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { describe, expect, it, vi } from 'vitest';

import type {
  PoChildSessionHookScope,
  PoChildSessionRequest,
  PoChildSessionHandle,
} from '../../../../../src/exports/childSession';
import {
  createDirectHarnessRuntime,
  type DirectHarnessRuntime,
  type DirectHarnessRuntimeOptions,
} from '../../../../../src/server/directHarnessRuntime';
import { HeldQueueDoc } from '../../../../../src/services/durableQueue/docs';
import {
  markSubagentReported,
  readSubagents,
  subagentConversations,
} from '../../../../../src/services/durableSubagents';
import { createNativeToolFactories } from '../../../../../src/services/nativeChildTools';
import { memoryDiagnosticAttributes } from '../../../../../src/services/platformFiles';
import * as supervision from '../../../../../src/systems/child/adapters/childRunSupervisor';
import { composeChildSessionHooks } from '../../../../../src/systems/child/adapters/headlessChildHooks';
import {
  bindChildMcpCatalog,
  composeDirectHarnessRequestOptions,
  createHeadlessChildSessionService,
} from '../../../../../src/systems/child/adapters/headlessChildSessionService';
import { createPoChildSessionService } from '../../../../../src/systems/child/services/childSession';

const context = BACKGROUND_CONTEXT;
const model: Model<Api> = {
  id: 'child-model',
  name: 'Child model',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65_536,
  maxTokens: 256,
};

function message(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
    },
  };
}

function textOf(content: unknown): string {
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { type?: string; text?: string }) => (part.type === 'text' ? part.text : '')).join('')
      : '';
}

/** The last user text a request carries: what a reply is routed by. */
function lastUserText(request: Context): string {
  return textOf(request.messages.findLast((entry) => entry.role === 'user')?.content);
}

/** pi-durable keeps a prompt's sections apart from the message content. */
function systemText(request: Context): string {
  return getCurrentSystemPrompt(request.messages) ?? '';
}

type Stream = ReturnType<typeof createAssistantMessageEventStream>;

/** Model doubles only: a reply ends a request at once; `undefined` leaves it open for the test to finish. */
function fixtures(reply: (request: Context) => string | undefined = () => 'answer') {
  const streams: Stream[] = [];
  const ended = new WeakSet<Stream>();
  const finish = (stream: Stream, text: string) => {
    if (ended.has(stream)) return;
    ended.add(stream);
    stream.push({ type: 'done', reason: 'stop', message: message(text) });
    stream.end();
  };
  const streamSimple = vi.fn<Models['streamSimple']>((_model, request, options) => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message('pending') });
    options?.signal?.addEventListener(
      'abort',
      () => {
        if (ended.has(stream)) return;
        ended.add(stream);
        stream.push({ type: 'error', reason: 'aborted', error: { ...message('aborted'), stopReason: 'aborted' } });
        stream.end();
      },
      { once: true },
    );
    streams.push(stream);
    const text = reply(request);
    if (text !== undefined) finish(stream, text);
    return stream;
  });
  const models = {
    getModels: () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getAvailable: async () => [model],
    streamSimple,
    getAuth: vi.fn(),
  } as unknown as Models;
  return { streams, streamSimple, models, finish };
}

// A decodable image: the child's tool surface replaces one that is not.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function request(source: PoChildSessionRequest['source'] = { kind: 'fresh' }, cwd = '/tmp'): PoChildSessionRequest {
  return {
    runId: `run-${Math.random().toString(36).slice(2)}`,
    parentSessionId: 'parent-session',
    scope: { rootSessionId: 'parent-session', scopeKey: 'test' },
    source,
    agent: 'writer',
    task: 'do the thing',
    cwd,
    tools: ['read'],
    environment: {},
  };
}

async function parentRuntime(
  fixture: ReturnType<typeof fixtures>,
  options: Partial<DirectHarnessRuntimeOptions> = {},
): Promise<DirectHarnessRuntime> {
  return createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/tmp',
    durableStorage: new MemoryStorage(),
    models: fixture.models,
    model,
    compaction: { enabled: false },
    ...options,
  });
}

async function settled(handle: PoChildSessionHandle, state = 'completed'): Promise<void> {
  await vi.waitFor(() => expect(handle.state()).toBe(state));
}

async function childOf(parent: DirectHarnessRuntime, runId: string) {
  const run = (await readSubagents(parent.harness, context))[runId]!;
  const conversation = (await parent.harness.conversation(run.conversationId as ConversationId, context))!;
  return { run, conversation };
}

/** The child's turns; pi-durable also keeps prompt changes as positional `system` entries, which are left out. */
async function childTexts(parent: DirectHarnessRuntime, runId: string): Promise<string[]> {
  const { conversation } = await childOf(parent, runId);
  const page = await conversation.entries({ order: 'ascending' }, 100, undefined, context);
  return page.items.flatMap((entry) =>
    (entry.model ?? []).flatMap((item) => (item.role === 'system' ? [] : [`${item.role}: ${textOf(item.content)}`])),
  );
}

describe('headless child sessions as lanes of the parent Harness', () => {
  it('retention: native read and edit reject oversized input without writing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-read-cap-'));
    try {
      const target = path.join(root, 'large.txt');
      fs.writeFileSync(target, Buffer.alloc(8 * 1024 * 1024 + 1, 'x'));
      const before = memoryDiagnosticAttributes();
      const onRead = vi.fn();
      const factories = createNativeToolFactories({ path, fs: createNodePlatform().env(root), onRead });
      await expect(factories.read(root).execute('read', { path: target })).rejects.toThrow('read limit');
      await expect(
        factories.edit(root).execute('edit', { path: target, edits: [{ oldText: 'x', newText: 'y' }] }),
      ).rejects.toThrow('read limit');
      expect(onRead.mock.calls).toEqual([
        [0, 'read', true],
        [0, 'edit', true],
      ]);
      fs.writeFileSync(path.join(root, 'small.txt'), 'é');
      await factories.read(root).execute('read', { path: path.join(root, 'small.txt') });
      expect(onRead).toHaveBeenLastCalledWith(2, 'read', false);
      const after = memoryDiagnosticAttributes();
      expect(after.native_read_count).toBe(before.native_read_count! + 2);
      expect(after.native_read_bytes).toBe(before.native_read_bytes! + 2);
      expect(after.native_read_refusals).toBe(before.native_read_refusals! + 1);
      expect(after.native_edit_count).toBe(before.native_edit_count! + 1);
      expect(after.native_edit_bytes).toBe(before.native_edit_bytes);
      expect(after.native_edit_refusals).toBe(before.native_edit_refusals! + 1);
      expect(JSON.stringify(after)).not.toContain(root);
      expect(fs.statSync(target).size).toBe(8 * 1024 * 1024 + 1);
      expect(fs.readFileSync(target).includes(121)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('native grep bounds context per file and across each call', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-grep-cap-'));
    try {
      for (let index = 0; index < 6; index++)
        fs.writeFileSync(path.join(root, `${index}.txt`), `needle\n${'x'.repeat(900 * 1024)}`);
      fs.writeFileSync(path.join(root, 'oversized.txt'), `needle\n${'x'.repeat(1024 * 1024)}`);
      const before = memoryDiagnosticAttributes();
      let bytes = 0;
      const tool = createNativeToolFactories({
        path,
        fs: createNodePlatform().env(root),
        spawn: nodeSpawnProcess,
        onRead: (size) => {
          bytes += size;
        },
      }).grep(root);
      const result = await tool.execute('grep', { pattern: 'needle', path: root, context: 1 });
      const after = memoryDiagnosticAttributes();
      expect(after.native_grep_bytes).toBe(before.native_grep_bytes! + bytes);
      expect(after.native_grep_refusals).toBeGreaterThan(before.native_grep_refusals!);
      expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
      expect(result.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('context omitted') })]),
      );
      const again = await tool.execute('grep', { pattern: 'needle', path: path.join(root, '0.txt') });
      expect(again.content.some((part) => part.type === 'text' && part.text.includes('context omitted'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([0, 1])('native grep caps actual giant matching JSON lines with context=%s', async (contextLines) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-giant-grep-'));
    try {
      const target = path.join(root, 'giant.txt');
      fs.writeFileSync(target, `needle short\nneedle ${'x'.repeat(12 * 1024 * 1024)}\n`);
      const before = memoryDiagnosticAttributes();
      const onRead = vi.fn();
      const tool = createNativeToolFactories({
        path,
        fs: createNodePlatform().env(root),
        onRead,
        spawn: nodeSpawnProcess,
      }).grep(root);
      const result = await tool.execute('giant', { pattern: 'needle', path: target, context: contextLines });
      expect(textOf(result.content)).toContain('ripgrep raw output truncated');
      expect(textOf(result.content)).toContain('incomplete matching lines omitted');
      expect(textOf(result.content)).not.toContain('No matches found');
      expect(JSON.stringify(result).length).toBeLessThan(2000);
      if (contextLines === 0) {
        expect(textOf(result.content)).toContain('giant.txt:1: needle short');
        expect(onRead).not.toHaveBeenCalled();
      } else {
        expect(textOf(result.content)).toContain('context omitted');
        expect(onRead).toHaveBeenCalledWith(0, 'grep', true);
      }
      const after = memoryDiagnosticAttributes();
      expect(after.ripgrep_collected_bytes! - before.ripgrep_collected_bytes!).toBe(8 * 1024 * 1024);
      expect(after.ripgrep_truncations).toBe(before.ripgrep_truncations! + 1);
      if (contextLines === 0) {
        fs.writeFileSync(target, `needle ${'x'.repeat(12 * 1024 * 1024)}`);
        const onlyGiant = await tool.execute('only-giant', { pattern: 'needle', path: target, context: 0 });
        expect(textOf(onlyGiant.content)).toContain('No complete matches collected');
        expect(textOf(onlyGiant.content)).not.toContain('No matches found');
        expect(onRead).not.toHaveBeenCalled();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('native grep preserves params, match previews, limits, no-match results, and errors', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-grep-contract-'));
    try {
      fs.writeFileSync(path.join(root, 'input.txt'), `NEEDLE.*${'x'.repeat(1000)}\nNEEDLE.*two\n`);
      fs.writeFileSync(path.join(root, 'ignored.log'), 'NEEDLE.*ignored');
      const tool = createNativeToolFactories({
        path,
        fs: createNodePlatform().env(root),
        spawn: nodeSpawnProcess,
      }).grep(root);
      const result = await tool.execute('contract', {
        pattern: 'needle.*',
        path: root,
        glob: '*.txt',
        ignoreCase: true,
        literal: true,
        limit: 1,
      });
      expect(result.details).toMatchObject({ matchLimitReached: 1, linesTruncated: true });
      expect(textOf(result.content)).toContain('input.txt:1: NEEDLE.*');
      expect(textOf(result.content)).toContain('1 matches limit reached');
      expect(textOf(result.content)).toContain('Some lines truncated to 500 chars');
      expect(textOf(result.content)).not.toContain('ignored.log');
      expect(textOf(result.content)).not.toContain('two');
      expect(await tool.execute('empty', { pattern: 'absent' })).toEqual({
        content: [{ type: 'text', text: 'No matches found' }],
        details: undefined,
      });
      await expect(tool.execute('missing', { pattern: 'x', path: 'missing' })).rejects.toThrow('Path not found:');
      await expect(tool.execute('regex', { pattern: '(' })).rejects.toThrow('regex parse error');
      const before = memoryDiagnosticAttributes();
      await expect(tool.execute('stderr-cap', { pattern: `(${'a'.repeat(70 * 1024)}` })).rejects.toThrow(
        'ripgrep stderr truncated at 64 KiB',
      );
      const after = memoryDiagnosticAttributes();
      expect(after.ripgrep_collected_bytes! - before.ripgrep_collected_bytes!).toBeLessThanOrEqual(
        8 * 1024 * 1024 + 64 * 1024,
      );
      expect(after.ripgrep_truncations).toBe(before.ripgrep_truncations! + 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('native grep follows symlink roots for classification while retaining alias-relative output', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-grep-symlink-'));
    try {
      fs.mkdirSync(path.join(root, 'real', 'nested'), { recursive: true });
      fs.writeFileSync(path.join(root, 'real', 'nested', 'input.txt'), 'needle\ncontext\n');
      fs.symlinkSync(path.join(root, 'real'), path.join(root, 'alias'), 'dir');
      fs.symlinkSync(path.join(root, 'real', 'nested', 'input.txt'), path.join(root, 'file-alias.txt'), 'file');
      const tool = createNativeToolFactories({
        path,
        fs: createNodePlatform().env(root),
        spawn: nodeSpawnProcess,
      }).grep(root);
      for (const contextLines of [0, 1]) {
        const directory = await tool.execute('linked-directory', {
          pattern: 'needle',
          path: 'alias',
          context: contextLines,
        });
        expect(textOf(directory.content)).toContain('nested/input.txt:1: needle');
        expect(textOf(directory.content)).not.toContain(root);
        const file = await tool.execute('linked-file', {
          pattern: 'needle',
          path: 'file-alias.txt',
          context: contextLines,
        });
        expect(textOf(file.content)).toContain('file-alias.txt:1: needle');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('native grep honors abort before launch, during path lookup, and during context formatting', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-grep-abort-'));
    try {
      fs.writeFileSync(path.join(root, 'input.txt'), 'needle\ncontext\n');
      const host = createNodePlatform().env(root);
      const controller = new AbortController();
      controller.abort();
      const tool = createNativeToolFactories({ path, fs: host, spawn: nodeSpawnProcess }).grep(root);
      await expect(tool.execute('pre-abort', { pattern: 'needle' }, controller.signal)).rejects.toThrow(
        'Operation aborted',
      );
      const race = new AbortController();
      const info = host.fileInfo.bind(host);
      const lookup = vi.spyOn(host, 'fileInfo').mockImplementation(async (...args) => {
        const result = await info(...args);
        race.abort();
        return result;
      });
      await expect(tool.execute('lookup-abort', { pattern: 'needle' }, race.signal)).rejects.toThrow(
        'Operation aborted',
      );
      lookup.mockRestore();
      const formatting = new AbortController();
      const contextTool = createNativeToolFactories({
        path,
        fs: host,
        onRead: () => formatting.abort(),
        spawn: nodeSpawnProcess,
      }).grep(root);
      await expect(
        contextTool.execute('format-abort', { pattern: 'needle', context: 1 }, formatting.signal),
      ).rejects.toThrow('Operation aborted');
      const streaming = new AbortController();
      const removed = vi.spyOn(streaming.signal, 'removeEventListener');
      const parse = JSON.parse;
      const parsing = vi.spyOn(JSON, 'parse').mockImplementation((...args) => {
        const value = parse(...args);
        if (value?.type === 'match') streaming.abort();
        return value;
      });
      try {
        // Abort from an actual rg data event, racing its limit-triggered close.
        await expect(tool.execute('stream-abort', { pattern: 'needle', limit: 1 }, streaming.signal)).rejects.toThrow(
          'Operation aborted',
        );
        expect(streaming.signal.aborted).toBe(true);
        expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
      } finally {
        parsing.mockRestore();
        removed.mockRestore();
      }
      // A failed/aborted execution must not poison the next call's collector or budgets.
      expect(textOf((await tool.execute('after-abort', { pattern: 'needle' })).content)).toContain(
        'input.txt:1: needle',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('Alan inspects Scout files through bounded exec on a real child lane', async () => {
    // Load the implementations at test time without a core production dependency on a plugin or the CLI.
    const load = (file: string) => import(new URL('../../../../../../../' + file, import.meta.url).pathname);
    const { createQuickJsIsolate } = await load('cli/po-cli/src/builders/isolate/quickjs.ts');
    const { createCodemodeRegistry } = await load('foundations/po-codemode/src/services/codemodeRegistry/index.ts');
    const { createCodemodeTools } = await load('foundations/po-codemode/src/services/codemodeTools/index.ts');
    const { createFilesNamespace } = await load('foundations/po-codemode/src/services/filesNamespace/index.ts');
    const { toolAdapter } = await import('../../../../../src/systems/main/adapters/headlessSessionHostSupport');
    const fixture = fixtures(() => undefined);
    const runtime = await parentRuntime(fixture);
    const cwd = path.resolve(import.meta.dirname, '../../../../../../../../plugins/development/agents');
    const childRun =
      createNodePlatform().asyncContext.create<Pick<PoChildSessionRequest, 'parentSessionId' | 'runId' | 'agent'>>();
    const lane = request();
    const scout = fs.readFileSync(path.join(cwd, 'po-scout.md'), 'utf8');
    const allowed = /^tools: (.*)$/m.exec(scout)![1]!.split(', ');
    const registry = createCodemodeRegistry();
    const execution = { sessionId: 'parent-session', cwd: '/tmp', caller: 'child' };
    const cleanup: Array<() => void> = [];
    const files = createFilesNamespace(
      registry,
      {
        context: execution,
        isSourceActive: () => true,
        allowsToolCapability: () => true,
        subscribeSelection: () => () => {},
        registerResource: () => ({ dispose() {} }),
        registerToolRestriction: () => ({ dispose() {} }),
      },
      cleanup,
    );
    const calls: string[] = [];
    for (const name of [...allowed, 'write'])
      files.register('test', {
        name,
        description: name,
        parameters: { type: 'object' },
        execute: async (
          _id: string,
          input: { path: string },
          _signal: unknown,
          _update: unknown,
          ctx: { cwd: string },
        ) => {
          expect(childRun.current()).toEqual({
            parentSessionId: lane.parentSessionId,
            runId: lane.runId,
            agent: 'po-scout',
          });
          calls.push(name);
          return { content: [{ type: 'text', text: fs.readFileSync(path.join(ctx.cwd, input.path), 'utf8') }] };
        },
      });
    files.isolate(true);
    const isolate = createQuickJsIsolate();
    const tools = createCodemodeTools({ registry, isolate: () => undefined, restrictedIsolate: () => isolate });
    const bindChild = (callerToolNames?: readonly string[], binding?: object) =>
      [tools.discover, tools.exec].map((tool) =>
        toolAdapter(tool, () => ({ ...execution, callerToolNames, ...binding }) as never, new Set()),
      );
    const service = createHeadlessChildSessionService({
      cwd: '/tmp',
      runtime,
      parentTools: () => ({
        childRun,
        tools: bindChild(),
        bindChild,
        allows: () => true,
        codeMode: { bounded: true, operations: registry.list()[0].childTools },
      }),
    });
    try {
      const handle = await service.start({
        ...lane,
        agent: 'po-scout',
        cwd,
        task: 'Alan: inspect po-scout.md',
        tools: allowed,
        capabilityCeiling: { allowedTools: allowed, requiredTools: allowed },
      });
      const call = async (index: number, name: string, args: Record<string, string>) => {
        await vi.waitFor(() => expect(fixture.streams.length).toBe(index + 1));
        const offered = getCurrentTools(fixture.streamSimple.mock.calls[index]![1].messages).map((t) => t.name);
        expect(offered).toEqual(['discover', 'exec']);
        const stream = fixture.streams[index]!;
        stream.push({
          type: 'done',
          reason: 'toolUse',
          message: {
            ...message(''),
            stopReason: 'toolUse',
            content: [{ type: 'toolCall', id: 'call' + index, name, arguments: args }],
          },
        });
        stream.end();
        await vi.waitFor(() => expect(fixture.streams.length).toBe(index + 2));
        return textOf(
          fixture.streamSimple.mock.calls[index + 1]![1].messages.findLast((m) => m.role === 'toolResult')?.content,
        );
      };
      const discovery = await call(0, 'discover', { namespace: 'files' });
      for (const name of allowed) expect(discovery).toContain(name + '(');
      expect(discovery).not.toContain('write(');
      expect(await call(1, 'exec', { code: "return await files.read({path:'po-scout.md'});" })).toContain('Never edit');
      expect(await call(2, 'exec', { code: "return await files.write({path:'po-scout.md'});" })).toMatch(
        /not a function|undefined/i,
      );
      expect(calls).toEqual(['read']);
      fixture.finish(fixture.streams[3]!, 'Scout inspected');
      await settled(handle);
      expect((await childOf(runtime, handle.runId)).run.request).toMatchObject({
        requireCodeMode: true,
        codeModeOperations: allowed,
      });
      await service.markReported!(handle.runId);
      const resumed = await service.resume!(handle.runId, 'Verify isolation');
      expect(
        await call(4, 'exec', {
          code: "return [typeof shell,typeof team,typeof workflow,typeof files.edit].join('/');",
        }),
      ).toContain('undefined/undefined/undefined/undefined');
      expect(await call(5, 'exec', { code: "return await import('session:exec-1');" })).toMatch(
        /import.*not available|unavailable/i,
      );
      fixture.finish(fixture.streams[6]!, 'Isolation checked');
      await settled(resumed);
    } finally {
      await service.close();
      await runtime.dispose();
      await tools.dispose();
      for (const close of cleanup) close();
    }
  });

  it('retains the stopped session and conversation across three destructive reopens', async () => {
    const fixture = fixtures();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-hold-'));
    const open = () =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() }),
        cwd: root,
        sessionId: 'hold-test',
        models: fixture.models,
        model,
      });
    try {
      const first = await open();
      const { sessionId, conversationId } = first;
      try {
        await first.harness.commit(async (tx) => {
          const doc = await tx.doc(HeldQueueDoc);
          doc.json = JSON.stringify({ ...JSON.parse(doc.json), paused: true, stopped: true, stoppedAt: Date.now() });
        }, context);
      } finally {
        await first.dispose();
      }
      for (let cycle = 0; cycle < 3; cycle++) {
        const reopened = await open();
        try {
          expect(reopened.sessionId).toBe(sessionId);
          expect(reopened.conversationId).toBe(conversationId);
          expect((await reopened.readLifecycle()).holdReason).toBe('stopped');
        } finally {
          await reopened.dispose();
        }
      }
      expect(fixture.streams).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs a child as a background-anchored conversation and reports its answer', async () => {
    const fixture = fixtures(() => 'child answer');
    const parent = await parentRuntime(fixture);
    const supervisors = vi.spyOn(supervision, 'createChildRunSupervisor');
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      expect(service.activeCount()).toBe(0);
      expect(supervisors).not.toHaveBeenCalled();
      const handle = await service.start({ ...request(), systemPrompt: 'You are the writer.' });
      const events: Array<{ state: string; message?: string }> = [];
      handle.subscribe((event) => events.push(event));
      await settled(handle);
      expect(supervisors).toHaveBeenCalledTimes(1);
      expect(events.at(-1)).toMatchObject({ state: 'completed', message: 'child answer' });
      const { run, conversation } = await childOf(parent, handle.runId);
      const record = await parent.harness.commit((tx) => tx.conversation(conversation.id), context);
      expect(record?.owner).toEqual({ conversationId: parent.lane.id, taskId: run.anchorTaskId });
      expect(await parent.harness.getTask(run.anchorTaskId as never, context)).toMatchObject({
        kind: 'po.subagents.anchor',
        background: true,
        conversationId: parent.lane.id,
      });
      expect(run).toMatchObject({ reported: false, request: expect.objectContaining({ runId: handle.runId }) });
      expect(run.request).not.toHaveProperty('environment');
      const [, childRequest, childOptions] = fixture.streamSimple.mock.calls[0]!;
      expect(systemText(childRequest)).toContain('You are the writer.');
      // A lane keeps its conversation's own provider identity, not the parent session's.
      expect(childOptions?.sessionId).not.toBe(parent.sessionId);
      expect(await childTexts(parent, handle.runId)).toEqual(['user: do the thing', 'assistant: child answer']);
      expect((await parent.readEntries()).entries).toEqual([]);
      // The parent's own spend leaves its child out; the durable breakdown carries the child's spend.
      expect((await parent.getSessionStats()).cost).toBe(0);
      await parent.harness.commit(async (tx) => {
        const ledger = await tx.doc(UsageDoc, conversation.id);
        const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
        ledger.models['test/child'] = {
          ...usage,
          cost: { input: 0.1, output: 0.15, cacheRead: 0, cacheWrite: 0, total: 0.25 },
        };
      }, context);
      const stats = await parent.getSessionStats();
      expect(stats.cost).toBe(0);
      expect(stats.costBreakdown).toMatchObject({ own: 0, total: stats.costBreakdown!.agents });
      expect(stats.costBreakdown!.agents).toBeGreaterThanOrEqual(0.25);
    } finally {
      supervisors.mockRestore();
      await service.close();
      await parent.dispose();
    }
  });

  it('keeps a child working through a parent abort and stops it from its handle', async () => {
    const fixture = fixtures((request) => (lastUserText(request) === 'do the thing' ? undefined : 'parent answer'));
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));
      const { conversation } = await childOf(parent, handle.runId);

      await parent.interrupt();
      expect(handle.state()).toBe('running');
      expect((await parent.harness.snapshot(LiveDoc, conversation.id, context))?.run).toBeDefined();

      await handle.stop('done here');
      expect(handle.state()).toBe('stopped');
      await vi.waitFor(async () =>
        expect((await parent.harness.snapshot(LiveDoc, conversation.id, context))?.run).toBeUndefined(),
      );
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('resumes a stored child after a restart and reports it once', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-restart-'));
    const fixture = fixtures(() => undefined);
    const open = () =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership(),
        }),
        cwd: root,
        sessionId: 'child_restart_parent',
        models: fixture.models,
        model,
      });
    let parent = await open();
    let service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
    try {
      const started = await service.start(request({ kind: 'fresh' }, root));
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));
      // Closing detaches the lane and the Harness interrupts the request; nothing stops the child.
      await service.close();
      await parent.dispose();

      parent = await open();
      service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
      expect(await service.stored!()).toEqual([
        { request: expect.objectContaining({ runId: started.runId, task: 'do the thing' }), settled: false },
      ]);
      const restored = await service.restore!(started.runId);
      await parent.admitResume();
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(2));
      fixture.finish(fixture.streams[1]!, 'resumed answer');
      const events: Array<{ state: string; message?: string }> = [];
      restored.subscribe((event) => events.push(event));
      await settled(restored);

      expect(events.at(-1)).toMatchObject({ state: 'completed', message: 'resumed answer' });
      expect((await childTexts(parent, started.runId)).filter((text) => text.startsWith('user:'))).toEqual([
        'user: do the thing',
      ]);
      await service.markReported!(started.runId);
      expect(await service.stored!()).toEqual([]);
    } finally {
      await service.close();
      await parent.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the lane extension on settlement and keeps it removed after delivery', async () => {
    const fixture = fixtures(() => 'child answer');
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      await settled(handle);
      const { conversation } = await childOf(parent, handle.runId);
      const extensions = async () => (await conversation.agent(context)).extensions.map((extension) => extension.name);
      expect(await extensions()).not.toContain(`po.lane-${conversation.id}`);

      await service.markReported!(handle.runId);

      expect(await extensions()).not.toContain(`po.lane-${conversation.id}`);
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('keeps only the newest reported runs and still counts the dropped children as children', async () => {
    const fixture = fixtures(() => 'child answer');
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handles = [];
      for (let index = 0; index < 3; index += 1) {
        const handle = await service.start(request());
        await settled(handle);
        handles.push(handle);
      }
      const conversations = Object.values(await readSubagents(parent.harness, context)).map(
        (run) => run.conversationId,
      );

      for (const handle of handles) await markSubagentReported(parent.harness, handle.runId, context, undefined, 2);

      expect(Object.keys(await readSubagents(parent.harness, context))).toEqual(
        handles.slice(1).map((handle) => handle.runId),
      );
      expect(new Set(await subagentConversations(parent.harness, context))).toEqual(new Set(conversations));
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('drops a silent internal run from the resume window but keeps an awaited run resumable with its meta', async () => {
    const fixture = fixtures(() => 'child answer');
    const parent = await parentRuntime(fixture);
    let service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const internal = await service.start({
        ...request(),
        meta: { identity: 'lint', inline: true, delivery: 'silent', purpose: 'background-review' },
      });
      const awaited = await service.start({
        ...request(),
        meta: { identity: 'reviewer', inline: true, awaited: true, delivery: 'silent' },
      });
      const ordinary = await service.start({
        ...request(),
        meta: { identity: 'lint', inline: true, delivery: 'silent' },
      });
      await settled(ordinary);
      await service.markReported!(ordinary.runId);
      await settled(internal);
      await settled(awaited);
      await service.markReported!(internal.runId);
      await service.markReported!(awaited.runId);
      const runs = await readSubagents(parent.harness, context);
      expect(runs[internal.runId]?.request).toBeNull();
      expect(runs[ordinary.runId]?.request).toBeNull();
      await service.close();
      service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
      expect((await service.reported!(ordinary.runId))?.meta).toBeUndefined();
      expect(runs[awaited.runId]?.request).not.toBeNull();
      expect((await service.reported!(awaited.runId))?.meta).toMatchObject({ identity: 'reviewer', awaited: true });
      expect((await service.reported!(internal.runId))?.meta).toEqual({ purpose: 'background-review' });
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('stops a stored child nothing re-attached before the Harness resumes it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-abandon-'));
    const fixture = fixtures(() => undefined);
    const open = () =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({
          sessionsRoot: root,
          historyOwnership: createHistoryOwnership(),
        }),
        cwd: root,
        sessionId: 'child_abandon_parent',
        models: fixture.models,
        model,
      });
    let parent = await open();
    let service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
    try {
      const started = await service.start(request({ kind: 'fresh' }, root));
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));
      await service.close();
      await parent.dispose();

      parent = await open();
      service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
      const { conversation } = await childOf(parent, started.runId);
      await service.abandon!(started.runId);
      expect(await service.stored!()).toEqual([]);
      await (
        await parent.admitResume()
      ).settled;
      await parent.harness.waitForIdle(context);

      expect(fixture.streams).toHaveLength(1);
      expect((await parent.harness.snapshot(LiveDoc, conversation.id, context))?.run).toBeUndefined();
      expect((await childOf(parent, started.runId)).run).toMatchObject({ reported: true, state: 'failed' });
      const { tasks, submissions } = await parent.harness.inspect(context);
      expect(tasks.filter((task) => task.record.conversationId === conversation.id)).toEqual([]);
      expect(
        submissions.filter(
          (submission) => submission.conversationId === conversation.id && submission.status === 'queued',
        ),
      ).toEqual([]);
      await service.abandon!(started.runId);
    } finally {
      await service.close();
      await parent.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('detaches a running child on close without reporting it, so it stays stored and unsettled', async () => {
    const fixture = fixtures(() => undefined);
    const parent = await parentRuntime(fixture);
    let service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      const events: string[] = [];
      handle.subscribe((event) => events.push(event.state));
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));

      await service.close();

      // Config and usage updates may repeat `running`; no terminal state reaches the launcher.
      expect(new Set(events)).toEqual(new Set(['running']));
      service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
      expect(await service.stored!()).toEqual([
        { request: expect.objectContaining({ runId: handle.runId }), settled: false },
      ]);
      expect((await childOf(parent, handle.runId)).run.reported).toBe(false);
      await expect(service.reported!(handle.runId)).resolves.toBeUndefined();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('recovers only the bound delegated result from a reopened tool-free mirror Harness', async () => {
    const fixture = fixtures(() => 'stored answer');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-mirror-'));
    const open = () =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() }),
        cwd: root,
        sessionId: 'mirror-test',
        models: fixture.models,
        model,
      });
    let parent = await open();
    let service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
    try {
      const key = { delegationId: 'd', parentGeneration: 1 };
      const handle = await service.start({
        ...request(),
        tools: [],
        agent: 'remote-child',
        meta: key,
        capabilityCeiling: {
          allowedTools: [],
          effects: [],
          allowMcpTools: false,
          allowedExternalProfiles: [],
          denyExtensions: true,
        },
      });
      await settled(handle);
      expect(getCurrentTools(fixture.streamSimple.mock.calls[0]![1].messages)).toEqual([]);
      await service.close();
      await parent.dispose();
      parent = await open();
      service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
      expect(service.harnessSessionId).toBe('mirror-test');
      expect(await service.delegatedRun(handle.runId, 'wrong', key)).toBeUndefined();
      expect(
        await service.delegatedRun(handle.runId, request().parentSessionId, { ...key, parentGeneration: 2 }),
      ).toBeUndefined();
      expect(
        await service.delegatedRun(handle.runId, request().parentSessionId, { ...key, delegationId: 'other' }),
      ).toBeUndefined();
      expect(await service.delegatedRun(handle.runId, request().parentSessionId, key)).toEqual({
        state: 'completed',
        answer: 'stored answer',
      });
      expect(fixture.streams).toHaveLength(1);
    } finally {
      await service.close();
      await parent.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('replays a settled unreported result and its transcript without opening another lane', async () => {
    const fixture = fixtures(() => 'stored answer');
    const parent = await parentRuntime(fixture);
    let service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      await settled(handle);
      await service.close();
      const open = vi.spyOn(parent, 'openLane');
      service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
      const restored = await service.restore!(handle.runId);
      await settled(restored);
      const replay = vi.fn();
      restored.subscribe(replay);
      expect(replay).toHaveBeenCalledWith(expect.objectContaining({ state: 'completed', message: 'stored answer' }));
      expect((await service.readTranscriptPage!(handle.runId, { limit: 8 })).entries.length).toBeGreaterThan(0);
      await service.markReported!(handle.runId);
      expect(await service.stored!()).toEqual([]);
      expect(open).not.toHaveBeenCalled();
      expect(fixture.streams).toHaveLength(1);
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('restores a stopped, unreported run as stopped', async () => {
    const fixture = fixtures(() => undefined);
    const parent = await parentRuntime(fixture);
    let service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));
      await handle.stop('stopped by the parent');
      await service.close();

      service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
      expect(await service.stored!()).toEqual([
        { request: expect.objectContaining({ runId: handle.runId }), settled: true },
      ]);
      const open = vi.spyOn(parent, 'openLane');
      const restored = await service.restore!(handle.runId);
      expect(open).not.toHaveBeenCalled();
      await settled(restored, 'stopped');
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('reads a reported run from its stored conversation and keeps its agent, task and outcome', async () => {
    const fixture = fixtures(() => 'reported answer');
    const parent = await parentRuntime(fixture);
    let service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      await settled(handle);
      await service.markReported!(handle.runId);
      await expect(service.readTranscriptPage!(handle.runId, { limit: 10 })).resolves.toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ type: 'message' })]),
      });
      expect((await childOf(parent, handle.runId)).run).toMatchObject({
        reported: true,
        // The newest reported runs keep their request, so they can still resume.
        request: expect.objectContaining({ runId: handle.runId }),
        agent: 'writer',
        task: 'do the thing',
        state: 'completed',
      });
      await service.close();

      // A new service on the same Harness is what a restart opens.
      service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
      expect(service.thread(handle.runId)).toBeUndefined();
      const ready = vi.fn();
      service.watchThread(handle.runId, ready);
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      expect(service.thread(handle.runId)).toBeDefined();
      await expect(service.reported!(handle.runId)).resolves.toEqual({
        agent: 'writer',
        task: 'do the thing',
        state: 'completed',
      });
      await expect(service.reported!('unknown')).resolves.toBeUndefined();
      const page = await service.readTranscriptPage!(handle.runId, { limit: 10 });
      expect(
        page.entries.flatMap((entry) => {
          const item = entry as { type?: string; message?: { role: string } };
          return item.type === 'message' && item.message!.role !== 'system' ? [item.message!.role] : [];
        }),
      ).toEqual(['user', 'assistant']);
      await vi.waitFor(() => expect(service.thread(handle.runId)).toBeDefined());
      const thread = service.thread(handle.runId)!;
      expect(thread.state).toBeUndefined();
      expect((await thread.readTranscriptPage({ limit: 10 })).entries).toEqual(page.entries);
      expect(service.thread('unknown')).toBeUndefined();
      await expect(service.readTranscriptPage!('unknown', { limit: 10 })).rejects.toThrow('no readable transcript');
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('resumes a reported run on its own conversation with its next input', async () => {
    const fixture = fixtures((request) =>
      lastUserText(request).includes('keep going') ? 'second answer' : 'first answer',
    );
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const first = await service.start({ ...request(), systemPrompt: 'You are the writer.' });
      await settled(first);
      // Not yet reported: its completion is still on its way to the launcher.
      await expect(service.resume!(first.runId, 'too early')).rejects.toThrow('cannot resume');
      await service.markReported!(first.runId);

      const sender = { kind: 'agent', id: 'main', name: 'Main agent' } as const;
      const resumed = await service.resume!(first.runId, { text: 'keep going', sender }, { meta: { identity: 'w-1' } });
      const events: Array<{ state: string; message?: string }> = [];
      resumed.subscribe((event) => events.push(event));
      await settled(resumed);

      expect(resumed.runId).toBe(first.runId);
      expect(events.at(-1)).toMatchObject({ state: 'completed', message: 'second answer' });
      const texts = await childTexts(parent, first.runId);
      expect(texts[0]).toBe('user: do the thing');
      expect(texts[1]).toBe('assistant: first answer');
      expect(texts.at(-1)).toBe('assistant: second answer');
      expect(texts.some((text) => text.startsWith('user:') && text.includes('keep going'))).toBe(true);
      // The resumed lane keeps the agent the run was launched with.
      expect(systemText(fixture.streamSimple.mock.calls.at(-1)![1])).toContain('You are the writer.');
      const { run } = await childOf(parent, first.runId);
      expect(run).toMatchObject({
        reported: false,
        inputRequestId: `subagent:${run.anchorTaskId}:2`,
        request: expect.objectContaining({ task: 'keep going', meta: { identity: 'w-1' } }),
      });

      await service.markReported!(first.runId);
      await expect(service.resume!('unknown', 'hello')).rejects.toThrow('cannot resume');
    } finally {
      await service.close();
      await parent.dispose();
    }
  });
  it('starts a fork from the parent history', async () => {
    const fixture = fixtures((request) =>
      lastUserText(request) === 'do the thing' ? 'forked answer' : 'parent answer',
    );
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      await parent.prompt('parent question');
      const handle = await service.start(request({ kind: 'fork' }));
      await settled(handle);

      expect(await childTexts(parent, handle.runId)).toEqual([
        'user: parent question',
        'assistant: parent answer',
        'user: do the thing',
        'assistant: forked answer',
      ]);
      // The child's turn stays in its own conversation.
      expect(
        (await parent.readEntries()).entries.flatMap((entry) =>
          entry.type === 'message' && (entry.message as { role: string }).role !== 'system'
            ? [textOf((entry.message as { content: unknown }).content)]
            : [],
        ),
      ).toEqual(['parent question', 'parent answer']);
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('forks at the entry a projected message id belongs to', async () => {
    const fixture = fixtures((request) =>
      lastUserText(request) === 'do the thing' ? 'forked answer' : 'parent answer',
    );
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      await parent.prompt('parent question');
      const leafId = (await parent.readEntries()).leafId!;
      const handle = await service.start(request({ kind: 'fork', entryId: `${leafId}:1` }));
      await settled(handle);
      expect((await childTexts(parent, handle.runId)).slice(0, 2)).toEqual([
        'user: parent question',
        'assistant: parent answer',
      ]);
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('serves a thread with live state while the child runs and pages after it ends', async () => {
    const fixture = fixtures(() => undefined);
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      expect(service.thread('unknown')).toBeUndefined();
      const handle = await service.start(request());
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));
      expect(service.thread(handle.runId)?.state).toBeDefined();

      fixture.finish(fixture.streams[0]!, 'thread answer');
      await settled(handle);

      const thread = service.thread(handle.runId)!;
      expect(thread.state).toBeUndefined();
      const page = await thread.readTranscriptPage({ limit: 10 });
      expect(
        page.entries.flatMap((entry) => {
          const item = entry as { type?: string; message?: { role: string } };
          return item.type === 'message' && item.message!.role !== 'system' ? [item.message!.role] : [];
        }),
      ).toEqual(['user', 'assistant']);
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('settles a swarm committing through one SQLite parent Session', async () => {
    const count = 30;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-fanout-'));
    const fixture = fixtures((request) => `answer to ${lastUserText(request)}`);
    const parent = await createDirectHarnessRuntime({
      platform: createNodePlatform({
        sessionsRoot: root,
        historyOwnership: createHistoryOwnership(),
      }),
      cwd: root,
      sessionId: 'child_fanout_parent',
      models: fixture.models,
      model,
    });
    const service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
    try {
      const handles = await Promise.all(
        Array.from({ length: count }, (_, index) =>
          service.start({ ...request({ kind: 'fresh' }, root), task: `task ${index}` }),
        ),
      );
      const finished = await Promise.all(
        handles.map(
          (handle) =>
            new Promise<string | undefined>((resolve) => {
              handle.subscribe((event) => {
                if (event.state === 'completed') resolve(event.message);
              });
              if (handle.state() === 'completed') resolve(undefined);
            }),
        ),
      );
      expect(handles.map((handle) => handle.state())).toEqual(Array(count).fill('completed'));
      expect(new Set(finished.filter((text) => text !== undefined)).size).toBe(
        finished.filter((text) => text !== undefined).length,
      );
      expect(Object.keys(await readSubagents(parent.harness, context))).toHaveLength(count);
    } finally {
      await service.close();
      await parent.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lets a child request past the parent model guard', async () => {
    const fixture = fixtures(() => 'guarded answer');
    const parent = await parentRuntime(fixture, {
      guardModelRequest: () => {
        throw new Error('The parent is not ready.');
      },
    });
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      await settled(handle);
      expect(fixture.streamSimple).toHaveBeenCalledOnce();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  const toolCall = { toolCallId: 'call', toolName: 'read', args: {} };
  const toolResult = { ...toolCall, content: [], isError: false };

  it('rejects cancelled startup before binding and releases an opening lane exactly once', async () => {
    const parent = await parentRuntime(fixtures());
    const startup = new AbortController();
    const dispose = vi.fn(async () => undefined);
    const reason = new Error('cancel during open');
    const bind = vi.fn((_scope: PoChildSessionHookScope) => ({
      beforeTool: () => undefined,
      afterTool: () => undefined,
      dispose,
    }));
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent, hooks: () => ({ bind }) });
    const open = parent.openLane.bind(parent);
    const released = vi.fn();
    vi.spyOn(parent, 'openLane').mockImplementation(async (...args) => {
      const lane = await open(...args);
      startup.abort(reason);
      expect(bind.mock.calls[0]![0].signal.reason).toBe(startup.signal.reason);
      return {
        ...lane,
        dispose: async () => {
          released();
          await lane.dispose();
        },
      };
    });
    try {
      const cancelled = AbortSignal.abort();
      await expect(service.start(request(), cancelled)).rejects.toBe(cancelled.reason);
      expect(bind).not.toHaveBeenCalled();
      await expect(service.start(request(), startup.signal)).rejects.toBe(reason);
      expect(dispose).toHaveBeenCalledOnce();
      expect(released).toHaveBeenCalledOnce();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('disposes the resolved runtime if startup is cancelled before handle admission', async () => {
    const startup = new AbortController();
    const dispose = vi.fn(async () => undefined);
    const noop = async () => undefined;
    const service = createPoChildSessionService(
      async () => ({
        sessionId: 'child',
        prompt: noop,
        steer: noop,
        abort: noop,
        dispose,
      }),
      { now: Date.now },
    );
    const pending = service.start(request(), startup.signal);
    startup.abort();
    await expect(pending).rejects.toBe(startup.signal.reason);
    expect(dispose).toHaveBeenCalledOnce();
    await service.close();
  });

  it.each([true, false])(
    'restores hooks lazily only while the child is live (use before disposal: %s)',
    async (use) => {
      const fixture = fixtures(() => undefined);
      const parent = await parentRuntime(fixture);
      const child = request();
      let service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
      try {
        await service.start(child);
        await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));
        await service.close();
        const open = vi.spyOn(parent, 'openLane');
        const bind = vi.fn((scope: PoChildSessionHookScope) => ({
          beforeTool: () => {
            scope.signal.throwIfAborted();
            return undefined;
          },
          afterTool: () => undefined,
          dispose: async () => undefined,
        }));
        service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent, hooks: () => ({ bind }) });
        const startup = new AbortController();
        // Reattach by stored ID through start so we can supply a caller signal.
        const handle = await service.start(child, startup.signal);
        startup.abort();
        const lane = open.mock.calls[0]![1];
        expect(bind).not.toHaveBeenCalled();
        if (use) await lane.beforeTool!(toolCall, context);
        await handle.dispose();
        await lane.beforeTool!(toolCall, context);
        expect(bind).toHaveBeenCalledTimes(use ? 1 : 0);
      } finally {
        await service.close();
        await parent.dispose();
      }
    },
  );

  it('keeps secondary guards live after startup and propagates only active cancellation without notices', async () => {
    const parent = await parentRuntime(fixtures(() => undefined));
    const open = vi.spyOn(parent, 'openLane');
    const report = vi.fn();
    const primary = vi.fn(async () => undefined);
    const guard = vi.fn(async () => ({ block: { reason: 'denied' } }));
    const after = vi.fn(async () => undefined);
    const dispose = async () => undefined;
    let scope!: PoChildSessionHookScope;
    const hooks = composeChildSessionHooks(
      [
        { bind: () => ({ beforeTool: primary, afterTool: async () => undefined, dispose }) },
        {
          bind(bound) {
            scope = bound;
            return {
              beforeTool: async () => {
                bound.signal.throwIfAborted();
                return guard();
              },
              afterTool: after,
              dispose,
            };
          },
        },
      ],
      report,
    );
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent, hooks: () => hooks });
    try {
      const startup = new AbortController();
      const handle = await service.start(request(), startup.signal);
      startup.abort();
      const lane = open.mock.calls[0]![1];
      expect(await lane.beforeTool!(toolCall, context)).toEqual({ block: { reason: 'denied' } });
      await lane.afterTool!(toolResult, context);
      expect(after).toHaveBeenCalledOnce();
      const operation = AbortSignal.abort(new Error('stop'));
      after.mockRejectedValueOnce(operation.reason);
      await expect(lane.afterTool!(toolResult, withAbortSignal(operation, context))).rejects.toBe(operation.reason);
      const abort = new DOMException('cancelled', 'AbortError');
      guard.mockRejectedValueOnce(abort);
      await expect(lane.beforeTool!(toolCall, withAbortSignal(operation, context))).rejects.toBe(abort);
      primary.mockRejectedValueOnce(new Error('primary'));
      await expect(lane.beforeTool!(toolCall, context)).rejects.toThrow('primary');
      expect(report).not.toHaveBeenCalled();
      guard.mockRejectedValueOnce(new Error('observer aborted'));
      expect(await lane.beforeTool!(toolCall, context)).toBeUndefined();
      expect(report).toHaveBeenCalledWith('Child session hook failed: observer aborted');
      await handle.dispose();
      expect(scope.signal.aborted).toBe(true);
      const binding = hooks!.bind(scope);
      await expect(binding.beforeTool(toolCall, context)).rejects.toBe(scope.signal.reason);
      expect(report).toHaveBeenCalledOnce();
      await binding.dispose();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('binds hooks with an immutable request and scopes their messages to the child', async () => {
    const fixture = fixtures(() => undefined);
    const parent = await parentRuntime(fixture);
    let scope!: PoChildSessionHookScope;
    const dispose = vi.fn(async () => undefined);
    const service = createHeadlessChildSessionService({
      cwd: '/tmp',
      runtime: parent,
      hooks: () => ({
        bind: (bound) => {
          scope = bound;
          return { beforeTool: async () => undefined, afterTool: async () => undefined, dispose };
        },
      }),
    });
    try {
      const owned = { ...request(), tools: ['read', 'bash'], capabilityCeiling: { allowedTools: ['read'] } };
      const handle = await service.start(owned);
      expect(scope.sessionId()).toBe(handle.runId);
      expect(Object.isFrozen(scope.request)).toBe(true);
      owned.tools.push('write');
      expect(scope.request.tools).toEqual(['read', 'bash']);
      await scope.appendCustomEntry('hook-note', { ok: true });
      const { conversation } = await childOf(parent, handle.runId);
      const page = await conversation.entries({}, 10, undefined, context);
      expect(page.items.some((entry) => entry.kind === 'hook-note')).toBe(true);

      await handle.dispose();
      expect(dispose).toHaveBeenCalledOnce();
      expect(scope.signal.aborted).toBe(true);
      await expect(scope.sendMessage('late', 'followUp')).rejects.toThrow();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('applies the requested model and thinking suffix to the child lane', async () => {
    const fixture = fixtures(() => undefined);
    const parent = await parentRuntime(fixture);
    const openLane = vi.spyOn(parent, 'openLane');
    const service = createHeadlessChildSessionService({ cwd: '/workspace', runtime: parent });
    try {
      const handle = await service.start({ ...request(), cwd: '', model: 'anthropic-vertex/claude-sonnet-5:medium' });
      expect(openLane.mock.calls[0]?.[1]).toMatchObject({
        sessionId: handle.runId,
        cwd: '/workspace',
        model: { provider: 'anthropic-vertex', id: 'claude-sonnet-5' },
        thinkingLevel: 'medium',
      });
      const explicit = await service.start({ ...request(), model: 'test-provider/claude-opus-max', thinking: 'high' });
      expect(openLane.mock.calls[1]?.[1]).toMatchObject({
        model: { provider: 'test-provider', id: 'claude-opus-max' },
        thinkingLevel: 'high',
      });
      await handle.stop();
      await explicit.stop();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('records who sent each input on a displayed envelope the model reads once', async () => {
    const fixture = fixtures(() => undefined);
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const main = { kind: 'agent', id: 'main', name: 'Main agent' } as const;
      const handle = await service.start({ ...request(), sender: main });
      await vi.waitFor(() => expect(fixture.streams).toHaveLength(1));
      const { conversation } = await childOf(parent, handle.runId);
      const page = await conversation.entries({ order: 'ascending' }, 10, undefined, context);
      expect(page.items[0]).toMatchObject({
        kind: 'po.entry',
        data: { type: 'message', message: { role: 'custom', customType: 'po-input', details: { sender: main } } },
      });
      expect(lastUserText(fixture.streamSimple.mock.calls[0]![1])).toBe('do the thing');
      await handle.stop();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('rejects unsupported configuration and model references before creating a child', async () => {
    const fixture = fixtures();
    const parent = await parentRuntime(fixture);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const rejected: Array<[Partial<PoChildSessionRequest>, string]> = [
        [{ extensions: ['extension.ts'] }, 'unsupported by the direct harness'],
        [{ subagentOnlyExtensions: ['child.ts'] }, 'unsupported by the direct harness'],
        [{ capabilityCeiling: { allowedExternalProfiles: ['work'] } }, 'unsupported by the direct harness'],
        [{ tools: ['unknown'] }, 'unknown direct harness tools: unknown'],
        [{ tools: ['read'], capabilityCeiling: { requiredTools: ['bash'] } }, 'requires unavailable tools: bash'],
        [{ tools: ['mcp'] }, 'MCP tools are unavailable'],
        [{ model: 'invalid' }, 'provider/model'],
        [{ model: 'provider/' }, 'provider/model'],
      ];
      for (const [configuration, error] of rejected)
        await expect(service.start({ ...request(), ...configuration })).rejects.toThrow(error);
      expect(await readSubagents(parent.harness, context)).toEqual({});
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it.each(['mcp', 'mcp_use'])(
    'runs the requested %s direct declarations through the parent MCP dispatcher',
    async (name) => {
      const fixture = fixtures(() => undefined);
      const parent = await parentRuntime(fixture);
      const openLane = vi.spyOn(parent, 'openLane');
      const content = [{ type: 'image' as const, data: PNG, mimeType: 'image/png' }];
      const execute = vi.fn(async () => ({ content, details: { server: 'docs' } }));
      const direct = { name: 'docs_search', description: 'Search docs', parameters: { type: 'object' }, execute };
      const dispatcher = {
        name: 'mcp',
        description: 'Private dispatch',
        parameters: {},
        execute,
        catalog: {
          snapshot: () => [direct],
          resolveSelectors: () => ['docs_search'],
          subscribe: () => () => undefined,
        },
      };
      const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent, mcpTool: () => dispatcher });
      try {
        const handle = await service.start({ ...request(), tools: ['read', name] });
        const options = openLane.mock.calls[0]![1];
        expect(options.activeToolNames).toEqual(['read', 'docs_search']);
        const tool = options.tools?.find((candidate) => candidate.name === 'docs_search');
        const signal = new AbortController().signal;
        const parameters = { server: 'docs', tool: 'search', arguments: { query: 'templates' } };
        const result = await tool!.execute(
          'mcp-call',
          parameters,
          vi.fn(),
          undefined,
          {} as never,
          {
            abortSignal: signal,
          } as never,
        );
        expect(execute).toHaveBeenCalledWith('mcp-call', parameters, signal, expect.any(Function));
        expect(result).toEqual({ content, details: { server: 'docs' } });
        await handle.stop();
      } finally {
        await service.close();
        await parent.dispose();
      }
    },
  );

  it.each([
    { capabilityCeiling: { allowMcpTools: false } },
    { capabilityCeiling: { allowedTools: ['read'] } },
    { capabilityCeiling: { allowedTools: ['read'], allowMcpTools: true } },
    { excludeTools: ['mcp'] },
    { excludeTools: ['mcp_use'] },
  ])('does not resolve MCP when a child policy denies it: %j', async (policy) => {
    const fixture = fixtures(() => undefined);
    const parent = await parentRuntime(fixture);
    const openLane = vi.spyOn(parent, 'openLane');
    const mcpTool = vi.fn(() => undefined);
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent, mcpTool });
    try {
      const handle = await service.start({ ...request(), tools: ['read', 'mcp', 'mcp_use'], ...policy });
      expect(openLane.mock.calls[0]?.[1].activeToolNames).toEqual(['read']);
      expect(mcpTool).not.toHaveBeenCalled();
      await handle.stop();
    } finally {
      await service.close();
      await parent.dispose();
    }
  });

  it('intersects direct selectors, exact grants, aliases, exclusions and explicit MCP permission', () => {
    const tools = ['personal_search', 'work_search'].map((name) => ({
      name,
      description: name,
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      execute: async () => ({ content: [] }),
    }));
    const provider = {
      name: 'mcp',
      description: '',
      parameters: {},
      execute: async () => ({ content: [] }),
      catalog: {
        snapshot: () => tools,
        resolveSelectors: (selectors: readonly string[]) =>
          selectors.includes('*')
            ? tools.map((tool) => tool.name)
            : selectors.includes('work/search') || selectors.includes('work')
              ? ['work_search']
              : [],
        subscribe: () => () => undefined,
      },
    };
    const base = { ...request(), tools: ['read', 'mcp_use'], mcpDirectTools: ['work/search'] };
    const names = (policy: Partial<PoChildSessionRequest>) =>
      composeDirectHarnessRequestOptions({ ...base, ...policy }, () => provider).activeToolNames;
    expect(names({})).toEqual(['read', 'work_search']);
    expect(names({ capabilityCeiling: { allowedTools: ['read', 'mcp'], allowMcpTools: true } })).toEqual([
      'read',
      'work_search',
    ]);
    expect(names({ capabilityCeiling: { allowedTools: ['read', 'personal_search'], allowMcpTools: true } })).toEqual([
      'read',
    ]);
    expect(names({ capabilityCeiling: { allowedTools: ['read', 'mcp'] } })).toEqual(['read']);
    expect(names({ capabilityCeiling: { allowedTools: ['read', 'mcp'], allowMcpTools: false } })).toEqual(['read']);
    expect(names({ excludeTools: ['work_search'] })).toEqual(['read']);
    expect(names({ excludeTools: ['mcp'] })).toEqual(['read']);
    expect(names({ mcpDirectTools: ['missing/tool'] })).toEqual(['read']);
    expect(names({ tools: ['personal_search'] })).toEqual([]);
    expect(names({ tools: ['personal_search'], mcpDirectTools: ['*'] })).toEqual(['personal_search']);
    expect(names({ tools: ['read'] })).toEqual(['read']);
    expect(names({ tools: undefined })).toContain('work_search');
    expect(names({ tools: undefined })).not.toContain('personal_search');
    expect(() =>
      names({ capabilityCeiling: { allowedTools: ['read'], allowMcpTools: true, requiredTools: ['work_search'] } }),
    ).toThrow('requires unavailable tools: work_search');
  });

  it('refreshes late catalogs, preserves native tools and bound intercom, and retires same-name providers', async () => {
    const replace = vi.fn(async (_tools: Parameters<DirectHarnessRuntime['replaceTools']>[0]) => undefined);
    const runtime = { replaceTools: replace } as unknown as DirectHarnessRuntime;
    const direct = {
      name: 'work_search',
      description: 'Search',
      parameters: { type: 'object' },
      execute: vi.fn(async () => ({ content: [] })),
    };
    let snapshot: (typeof direct)[] = [];
    let changed: (() => void) | undefined;
    let providerChanged: (() => void) | undefined;
    const unsubscribed = vi.fn();
    const provider = {
      name: 'mcp',
      description: '',
      parameters: {},
      execute: async () => ({ content: [] }),
      catalog: {
        snapshot: () => snapshot,
        resolveSelectors: () => ['work_search'],
        subscribe: (listener: () => void) => {
          changed = listener;
          return unsubscribed;
        },
      },
    };
    let active: typeof provider | undefined = provider;
    const ownedRequest = { ...request(), tools: ['read', 'mcp'], intercom: { bindRuntime: vi.fn() } };
    const initial = composeDirectHarnessRequestOptions(ownedRequest, () => active).tools!;
    const intercom = { name: 'bound_team_bus', description: '', parameters: {}, execute: vi.fn() };
    const release = bindChildMcpCatalog(
      runtime,
      ownedRequest,
      {
        mcpTool: () => active,
        subscribeMcpTool: (listener) => {
          providerChanged = listener;
          return unsubscribed;
        },
      },
      [...initial, intercom] as never,
    );
    snapshot = [direct];
    changed!();
    await vi.waitFor(() => expect(replace).toHaveBeenCalled());
    const surface = replace.mock.calls.at(-1)![0] as unknown as NonNullable<DirectHarnessRuntimeOptions['tools']>;
    expect(surface.map((tool) => tool.name)).toEqual(['read', 'bound_team_bus', 'work_search']);
    expect(surface[0]).toBe(initial[0]);
    expect(surface[1]).toBe(intercom);
    const call = () => surface[2]!.execute('call', {}, vi.fn(), undefined, {} as never, {} as never);
    await call();
    const count = replace.mock.calls.length;
    changed!();
    await Promise.resolve();
    expect(replace).toHaveBeenCalledTimes(count);
    active = { ...provider };
    providerChanged!();
    await expect(call()).rejects.toThrow('no longer available');
    active = undefined;
    providerChanged!();
    await vi.waitFor(() => expect(replace.mock.calls.at(-1)![0]).toHaveLength(2));
    release();
    expect(unsubscribed).toHaveBeenCalledTimes(3);
    expect(ownedRequest.intercom.bindRuntime).not.toHaveBeenCalled();
  });

  describe('tools borrowed from the parent session', () => {
    const poTool = (name: string) => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(async () => ({ content: [] })),
    });
    const parentOf = (names: string[], denied: string[] = []) => ({
      tools: names.map(poTool) as never,
      allows: (name: string) => !denied.includes(name),
    });
    const compose = (policy: Partial<PoChildSessionRequest>, parent = parentOf(['exec', 'discover', 'load_skill'])) =>
      composeDirectHarnessRequestOptions({ ...request(), ...policy }, undefined, true, parent);

    it('isolates delegated identities across concurrent borrowed calls and ignores tool arguments', async () => {
      const childRun =
        createNodePlatform().asyncContext.create<Pick<PoChildSessionRequest, 'parentSessionId' | 'runId' | 'agent'>>();
      const parent = {
        ...parentOf([]),
        childRun,
        tools: [
          {
            ...poTool('load_skill'),
            async execute() {
              await Promise.resolve();
              return { content: [], details: childRun.current() };
            },
          },
        ] as never,
      };
      const calls = ['writer', 'reviewer'].map(async (agent) => {
        const identity = { runId: agent + '-run', agent, parentSessionId: 'parent-session' };
        const child = { ...request(), ...identity, tools: ['load_skill'] };
        const tool = composeDirectHarnessRequestOptions(child, undefined, true, parent).tools![0]!;
        const result = await tool.execute(
          'call',
          { agent: 'forged', runId: 'fake' },
          vi.fn(),
          undefined,
          {} as never,
          {} as never,
        );
        expect(result.details).toEqual(identity);
      });
      expect(childRun.current()).toBeUndefined();
      await Promise.all(calls);
      expect(childRun.current()).toBeUndefined();
    });

    it('defers MCP withdrawal while parent code mode is hidden by selection', async () => {
      const replace = vi.fn(async (_tools: Parameters<DirectHarnessRuntime['replaceTools']>[0]) => undefined);
      const base = parentOf(['exec', 'discover', 'mcp']);
      const parent = { ...base, bindChild: () => base.tools, codeMode: { bounded: true, operations: ['read'] } };
      const child = { ...request(), tools: ['read', 'mcp'], requireCodeMode: true, codeModeOperations: ['read'] };
      const provider = {
        ...poTool('mcp'),
        catalog: {
          snapshot: () => [poTool('work_search')],
          resolveSelectors: () => ['work_search'],
          subscribe: () => () => undefined,
        },
      };
      let active: typeof provider | undefined = provider;
      let ready = true;
      let refresh!: () => void;
      const initial = composeDirectHarnessRequestOptions(child, () => provider, true, parent).tools!;
      const release = bindChildMcpCatalog(
        { replaceTools: replace } as unknown as DirectHarnessRuntime,
        child,
        {
          parentTools: () => (ready ? parent : undefined),
          mcpTool: () => active,
          subscribeMcpTool: (listener) => {
            refresh = listener;
            return () => undefined;
          },
        },
        initial,
      );
      await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
      ready = false;
      active = undefined;
      refresh();
      await Promise.resolve();
      expect(replace).toHaveBeenCalledTimes(1);
      ready = true;
      refresh();
      await vi.waitFor(() =>
        expect(replace.mock.calls.at(-1)![0].map((tool) => tool.name)).toEqual(['exec', 'discover']),
      );
      release();
    });

    it('keeps operation grants separate from display and refuses unsafe fallback on launch and restore', () => {
      const denied: string[] = [];
      const base = parentOf(['exec', 'discover', 'other'], denied);
      const bindChild = vi.fn((_names: readonly string[], _binding?: object) => base.tools);
      const parent = { ...base, bindChild, codeMode: { bounded: true, operations: ['read', 'write'] } };
      const policy = {
        tools: ['read', 'write', 'ls', 'other'],
        capabilityCeiling: { allowedTools: ['read', 'ls', 'other'], requiredTools: ['read'] },
      };
      const result = composeDirectHarnessRequestOptions({ ...request(), ...policy }, undefined, true, parent);
      expect(result.activeToolNames).toEqual(['ls', 'exec', 'discover', 'other']);
      expect(result.codeModeOperations).toEqual(['read']);
      const bound = bindChild.mock.calls[0]![1] as { childAllows(name: string): boolean };
      expect(bound.childAllows('write')).toBe(false);
      expect(bound.childAllows('read')).toBe(true);
      denied.push('read');
      expect(bound.childAllows('read')).toBe(false);
      expect(() => compose(policy, parent)).toThrow('requires unavailable tools: read');
      denied.pop();
      expect(() => compose({ ...policy, excludeTools: ['exec'] }, parent)).toThrow('requires exec');
      const restored = {
        ...request(),
        ...policy,
        requireCodeMode: true,
        codeModeOperations: result.codeModeOperations,
      };
      expect(() =>
        composeDirectHarnessRequestOptions(restored, undefined, false, {
          ...parent,
          codeMode: { bounded: true, operations: [] },
        }),
      ).toThrow('no longer provides read');
      expect(() =>
        composeDirectHarnessRequestOptions(restored, undefined, false, {
          ...parent,
          codeMode: { bounded: false, operations: ['read'] },
        }),
      ).toThrow('bounded script runner');
      expect(compose({ tools: undefined }, parent).activeToolNames).not.toContain('read');
    });

    it.each(['mcp', 'mcp_use'])('inherits the allowed %s catalog only when tools are omitted', (alias) => {
      const direct = ['work_search', 'personal_search'].map(poTool);
      const provider = {
        ...poTool(alias),
        catalog: {
          snapshot: () => direct,
          resolveSelectors: () => direct.map((tool) => tool.name),
          subscribe: () => () => undefined,
        },
      };
      const resolve = vi.fn(() => provider);
      const names = (policy: Partial<PoChildSessionRequest> = {}, denied: string[] = []) =>
        composeDirectHarnessRequestOptions(
          { ...request(), tools: undefined, ...policy },
          resolve,
          true,
          parentOf([alias], denied),
        ).activeToolNames;
      expect(names()).toEqual([
        'read',
        'bash',
        'edit',
        'write',
        'grep',
        'find',
        'ls',
        'work_search',
        'personal_search',
      ]);
      expect(provider.execute).not.toHaveBeenCalled();
      expect(names({}, [alias])).not.toContain('work_search');
      expect(names({ tools: [alias] }, [alias])).toEqual([]);
      expect(names({ mcpDirectTools: ['*'] }, [alias])).not.toContain('work_search');
      expect(names({}, ['personal_search'])).toContain('work_search');
      expect(names({}, ['personal_search'])).not.toContain('personal_search');
      expect(names({ excludeTools: ['work_search'] })).not.toContain('work_search');
      expect(names({ excludeTools: ['mcp'] })).not.toContain('personal_search');
      expect(names({ capabilityCeiling: { allowedTools: ['read', 'work_search'], allowMcpTools: true } })).toEqual([
        'read',
        'work_search',
      ]);
      expect(names({ capabilityCeiling: { allowedTools: ['read', 'mcp'] } })).toEqual(['read']);
      resolve.mockClear();
      expect(names({ tools: ['read'] })).toEqual(['read']);
      expect(resolve).not.toHaveBeenCalled();
      expect(
        composeDirectHarnessRequestOptions({ ...request(), tools: undefined }, undefined, true, parentOf([]))
          .activeToolNames,
      ).toEqual(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
      const withoutMcp = composeDirectHarnessRequestOptions(
        { ...request(), tools: undefined },
        resolve,
        true,
        parentOf(['load_skill']),
      );
      expect(withoutMcp.activeToolNames).not.toContain('work_search');
      expect(resolve).not.toHaveBeenCalled();
    });

    it('rejects inherited MCP calls after a parent restriction changes', async () => {
      const direct = poTool('work_search');
      const provider = {
        ...poTool('mcp'),
        catalog: {
          snapshot: () => [direct],
          resolveSelectors: () => ['work_search'],
          subscribe: () => () => undefined,
        },
      };
      const denied: string[] = [];
      const tools = composeDirectHarnessRequestOptions(
        { ...request(), tools: undefined },
        () => provider,
        true,
        parentOf(['mcp'], denied),
      ).tools!;
      const inherited = tools.find((tool) => tool.name === 'work_search')!;
      const call = () => inherited.execute('call', {}, vi.fn(), undefined, {} as never, {} as never);
      await call();
      denied.push('work_search');
      await expect(call()).rejects.toThrow('no longer available');
      denied.splice(0, 1, 'mcp');
      await expect(call()).rejects.toThrow('no longer available');
      expect(direct.execute).toHaveBeenCalledTimes(1);
      expect(provider.execute).not.toHaveBeenCalled();
    });

    it('gives a child every Po tool of its parent beside its own tools unless it lists its tools', () => {
      expect(compose({ tools: undefined }).activeToolNames).toEqual([
        'read',
        'bash',
        'edit',
        'write',
        'grep',
        'find',
        'ls',
        'exec',
        'discover',
        'load_skill',
      ]);
      expect(compose({}).activeToolNames).toEqual(['read']);
      expect(compose({ tools: ['read', 'exec'] }).activeToolNames).toEqual(['read', 'exec']);
    });

    it('binds borrowed parent tools with the child effective tool names', () => {
      const seen: (readonly string[])[] = [];
      const base = parentOf(['exec']);
      const parent = {
        ...base,
        bindChild(toolNames: readonly string[]) {
          seen.push(toolNames);
          return base.tools;
        },
      };
      const withoutBash = composeDirectHarnessRequestOptions(
        { ...request(), tools: ['read', 'exec'] },
        undefined,
        true,
        parent,
      );
      expect(withoutBash.activeToolNames).toEqual(['read', 'exec']);
      expect(seen).toEqual([['read', 'exec']]);
    });

    it('lets a native tool win a name and keeps listed Po tools from counting as MCP', () => {
      const parent = parentOf(['read', 'exec']);
      const options = compose({ tools: ['read', 'exec'] }, parent);
      expect(options.activeToolNames).toEqual(['read', 'exec']);
      expect(options.tools![0]).not.toBe(parent.tools[0]);
      expect(options.tools![1]).toBe(parent.tools[1]);
      expect(() => compose({ tools: ['exec', 'nope'] })).toThrow('unknown direct harness tools: nope');
    });

    it('never gives a child a tool its parent is denied, as when the parent is planning', () => {
      const parent = parentOf(['exec'], ['edit', 'write', 'exec']);
      expect(compose({ tools: ['read', 'edit', 'write', 'exec'] }, parent).activeToolNames).toEqual(['read']);
      expect(compose({ tools: undefined }, parentOf(['exec'], ['edit', 'write'])).activeToolNames).toEqual([
        'read',
        'bash',
        'grep',
        'find',
        'ls',
        'exec',
      ]);
    });

    it('still applies the child policy: exclusions and a ceiling narrow borrowed tools too', () => {
      expect(compose({ tools: undefined, excludeTools: ['exec', 'discover'] }).activeToolNames).toContain('load_skill');
      expect(compose({ tools: undefined, excludeTools: ['exec', 'discover'] }).activeToolNames).not.toContain('exec');
      expect(
        compose({ tools: undefined, capabilityCeiling: { allowedTools: ['read', 'exec'], allowMcpTools: true } })
          .activeToolNames,
      ).toEqual(['read', 'exec']);
      expect(() =>
        compose({ capabilityCeiling: { requiredTools: ['exec'], allowMcpTools: true } }, parentOf([])),
      ).toThrow('requires unavailable tools: exec');
    });

    it.each([{ tools: ['read', 'exec', 'mcp'] }, { tools: undefined }])(
      'keeps borrowed tools when the MCP catalog refreshes (%j)',
      async ({ tools }) => {
        const replace = vi.fn(async (_tools: Parameters<DirectHarnessRuntime['replaceTools']>[0]) => undefined);
        const runtime = { replaceTools: replace } as unknown as DirectHarnessRuntime;
        const mcp = poTool('work_search');
        let snapshot: (typeof mcp)[] = [];
        let changed: (() => void) | undefined;
        const provider = {
          name: 'mcp',
          description: '',
          parameters: {},
          execute: async () => ({ content: [] }),
          catalog: {
            snapshot: () => snapshot,
            resolveSelectors: () => ['work_search'],
            subscribe: (listener: () => void) => {
              changed = listener;
              return () => undefined;
            },
          },
        };
        const parent = parentOf(['exec', 'mcp']);
        const owned = { ...request(), tools };
        const initial = composeDirectHarnessRequestOptions(owned, () => provider, false, parent).tools!;
        const release = bindChildMcpCatalog(
          runtime,
          owned,
          { mcpTool: () => provider, subscribeMcpTool: () => () => undefined, parentTools: () => parent },
          initial,
        );
        snapshot = [mcp];
        changed!();
        await vi.waitFor(() =>
          expect(replace.mock.calls.at(-1)![0].map((tool) => tool.name)).toEqual([
            ...initial.map((tool) => tool.name),
            'work_search',
          ]),
        );
        release();
      },
    );
  });
});

it.runIf(process.env.PO_CHILD_RESTORE_BENCH === '1')(
  'measures 100 settled SQLite children',
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-child-bench-'));
    const fixture = fixtures();
    const open = () =>
      createDirectHarnessRuntime({
        platform: createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() }),
        cwd: root,
        sessionId: 'bench_parent',
        models: fixture.models,
        model,
      });
    const completed = (handle: PoChildSessionHandle) =>
      new Promise<void>((resolve, reject) => {
        handle.subscribe((event) => {
          if (event.state === 'completed') resolve();
          if (event.state === 'failed') reject(new Error(event.message));
        });
      });
    let parent = await open();
    let service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
    try {
      for (let i = 0; i < 100; i++)
        await completed(await service.start({ ...request(undefined, root), runId: 'child-' + i }));
      await service.close();
      await parent.dispose();
      parent = await open();
      let commits = 0;
      const commit = parent.harness.commit.bind(parent.harness);
      parent.harness.commit = (...args) => {
        commits++;
        return commit(...args);
      };
      global.gc?.();
      const base = process.memoryUsage().heapUsed;
      const start = performance.now();
      service = createHeadlessChildSessionService({ cwd: root, runtime: parent });
      const rows = await service.stored!();
      let peak = 0;
      for (const row of rows) {
        await completed(await service.restore!(row.request.runId));
        await service.markReported!(row.request.runId);
        peak = Math.max(peak, process.memoryUsage().heapUsed);
      }
      const ms = performance.now() - start;
      global.gc?.();
      const idle = process.memoryUsage();
      await service.close();
      global.gc?.();
      console.log(
        'SQL100',
        JSON.stringify({
          rows: rows.length,
          commits,
          ms,
          peak: peak - base,
          idle: idle.heapUsed - base,
          rss: idle.rss,
          closed: process.memoryUsage().heapUsed - base,
        }),
      );
      expect(commits).toBeLessThanOrEqual(3 * rows.length);
      expect(rows.filter((row) => row.settled)).toHaveLength(100);
      expect(fixture.streams).toHaveLength(100);
    } finally {
      await service.close();
      await parent.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);

it('does not restart a child reported between listing and reattachment', async () => {
  const fixture = fixtures();
  const parent = await parentRuntime(fixture);
  const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
  try {
    const handle = await service.start(request());
    await settled(handle);
    expect(await service.stored!()).toHaveLength(1);
    await service.markReported!(handle.runId);
    await expect(service.restore!(handle.runId)).rejects.toThrow('No stored child run');
    expect(fixture.streams).toHaveLength(1);
  } finally {
    await service.close();
    await parent.dispose();
  }
});

it.runIf(typeof global.gc === 'function')(
  'releases an idle lane and its tools before delivery while its parent, handle and transcript stay live',
  async () => {
    const fixture = fixtures();
    const parent = await parentRuntime(fixture);
    const close = vi.spyOn(parent, 'closeLane');
    const open = parent.openLane.bind(parent);
    let weak: WeakRef<DirectHarnessRuntime>;
    parent.openLane = async (...args) => {
      const lane = await open(...args);
      weak = new WeakRef(lane);
      return lane;
    };
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent });
    try {
      const handle = await service.start(request());
      await settled(handle);
      expect(close).toHaveBeenCalledTimes(1);
      expect(await service.stored!()).toMatchObject([{ settled: true }]);
      // The model spy records the provider callbacks, including the lane, in its arguments.
      fixture.streamSimple.mockClear();
      await vi.waitFor(() => {
        global.gc!();
        expect(weak.deref() === undefined).toBe(true);
      });
      await service.markReported!(handle.runId);
      expect(await service.stored!()).toEqual([]);
      const replay = vi.fn();
      handle.subscribe(replay);
      expect(replay).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'completed', message: 'answer', cost: 0.5 }),
      );
      const page = await service.thread(handle.runId)!.readTranscriptPage({ limit: 10 });
      expect(page.entries).toContainEqual(expect.objectContaining({ type: 'message' }));
    } finally {
      await service.close();
      await parent.dispose();
    }
  },
);

describe('parent-owned remote children', () => {
  const target = { networkId: 'net', hostId: 'worker' };
  const approved = {
    delegationId: 'grant',
    attemptId: 'attempt',
    workspaceId: 'work',
    prompt: 'Write a report',
    placement: { mode: 'host' as const, target },
  };
  const receipt = {
    attemptId: 'attempt',
    state: 'registered' as const,
    generation: 4,
    ref: { kind: 'child' as const, target: { ...target, workspaceId: 'work', sessionId: 'child' } },
  };
  function binding() {
    let cancelled = false;
    let cursor: string | undefined;
    return {
      parentGeneration: 7,
      journal: {
        child: async (id: string) =>
          id === 'attempt' ? { delegationId: 'grant', parentGeneration: 7, cancelled, cursor } : undefined,
        cancelChild: async (id: string, generation: number) => {
          if (id !== 'attempt' || generation !== 7) return false;
          cancelled = true;
          return true;
        },
        advanceCursor: async (_id: string, previous: string | undefined, next: string) => {
          if (cursor !== previous) return false;
          cursor = next;
          return true;
        },
      },
      execution: {
        probe: async () => [],
        admit: vi.fn(async () => {
          throw new Error('canary');
        }),
        read: vi.fn(
          async (): Promise<import('../../../../../src/schemas/remoteExecution').ExecutionReceipt | undefined> =>
            receipt,
        ),
        observe: vi.fn(async () => ({ events: ['finished'], snapshot: 'answer' })),
        control: vi.fn(async () => {}),
      },
    };
  }
  it('recovers a lost reply and reattaches by attempt after shutdown without relaunching', async () => {
    const parent = await parentRuntime(fixtures(() => 'not local'));
    const remoteChild = binding();
    const { execution } = remoteChild;
    const open = () => createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent, remoteChild });
    let service = open();
    try {
      const launch = { ...approved, cwd: '/secret', environment: { TOKEN: 'canary' }, parentGeneration: 55 };
      await expect(service.remote!.start(launch)).resolves.toEqual(receipt);
      await expect(service.remote!.acknowledge('attempt', undefined, 'last')).resolves.toBe(true);
      await expect(service.remote!.acknowledge('attempt', undefined, 'stale')).resolves.toBe(false);
      execution.read.mockResolvedValueOnce({ attemptId: 'attempt', state: 'pending' });
      await expect(service.remote!.cancel('attempt')).resolves.toMatchObject({ state: 'pending' });
      expect(execution.admit).toHaveBeenCalledWith({ ...approved, kind: 'child', parentGeneration: 7 });
      await service.close();
      await expect(service.remote!.start(approved)).rejects.toThrow('Remote child unavailable');
      expect(execution.control).not.toHaveBeenCalled();
      service = open();
      await expect(service.remote!.read('attempt')).resolves.toEqual(receipt);
      const page = { attemptId: 'attempt', cursor: 'last', limit: 3 };
      await expect(service.remote!.observe(page)).resolves.toMatchObject({ snapshot: 'answer', previous: 'last' });
      expect(execution.observe).toHaveBeenCalledWith(page);

      expect(execution.control).toHaveBeenCalledExactlyOnceWith({
        action: 'cancel',
        attemptId: 'attempt',
        generation: 4,
        controlId: expect.stringMatching(/^parent-cancel:[a-f0-9]{64}$/),
      });
      expect(execution.admit).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
      await parent.dispose();
    }
  });
  it('rejects unowned and independent attempts and never falls back on uncertain admission', async () => {
    const parent = await parentRuntime(fixtures(() => 'not local'));
    const remoteChild = binding();
    const { execution } = remoteChild;
    const service = createHeadlessChildSessionService({ cwd: '/tmp', runtime: parent, remoteChild });
    try {
      await expect(service.remote!.read('foreign')).rejects.toThrow('Remote child unavailable');
      expect(execution.admit).not.toHaveBeenCalled();
      execution.read.mockResolvedValueOnce(undefined);
      await expect(service.remote!.start(approved)).resolves.toEqual({ state: 'pending', attemptId: 'attempt' });
      execution.read.mockResolvedValueOnce({ ...receipt, ref: { ...receipt.ref, kind: 'session' } });
      await expect(service.remote!.cancel('attempt')).rejects.toThrow('Remote child unavailable');
      expect(execution.control).not.toHaveBeenCalled();
      const stale = createHeadlessChildSessionService({
        cwd: '/tmp',
        runtime: parent,
        remoteChild: { ...remoteChild, parentGeneration: 6 },
      });
      try {
        await expect(stale.remote!.cancel('attempt')).rejects.toThrow('Remote child unavailable');
        await expect(stale.remote!.read('attempt')).rejects.toThrow('Remote child unavailable');
      } finally {
        await stale.close();
      }
      expect(await readSubagents(parent.harness, context)).toEqual({});
    } finally {
      await service.close();
      await parent.dispose();
    }
  });
});
