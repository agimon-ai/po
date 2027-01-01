import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Storage } from '@agimon-ai/po-agent';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Api,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { getCurrentSystemPrompt } from '@earendil-works/pi-ai/utils/transcript';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PO_CONTEXT_CONTRIBUTIONS_CONTRACT,
  type PoContextContributionsService,
} from '../../../../../src/exports/contextContributions';
import type { PoHeadlessHostService } from '../../../../../src/exports/headless';
import type { LoadedServerPackage } from '../../../../../src/exports/serverPlugin';
import { makeGenerationGate } from '../../../../../src/server/generationGate';
import { serveSessionApis } from '../../../../../src/server/packageApiServer';
import type { ServerTelemetry } from '../../../../../src/services/serverTelemetry';
import { createHeadlessSessionHost } from '../../../../../src/systems/main/adapters/headlessSessionHost';
import { headlessPlugin } from '../../../../support/effectPlugin';

const model: Model<Api> = {
  id: 'test',
  name: 'Test',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  contextWindow: 65_536,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function response(text: string, tool = false) {
  const reason = tool ? 'toolUse' : 'stop';
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: 'assistant',
    content: tool ? [{ type: 'toolCall', id: 'once', name: text, arguments: {} }] : [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: reason,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  stream.push({ type: 'start', partial: message });
  stream.push({ type: 'done', reason, message });
  stream.end();
  return stream;
}

describe('first prompt while a contribution arrives late', () => {
  let broker: PoContextContributionsService;
  let root: string;
  let host: PoHeadlessHostService;
  let storage: Storage;
  let session: Awaited<ReturnType<typeof createHeadlessSessionHost>>;
  let apis: Awaited<ReturnType<typeof serveSessionApis>>;
  let resourceText: string;
  let reads: number;
  let hookCalls: number;
  let onRead: (() => void | Promise<void>) | undefined;
  let onHook: (() => void | Promise<void>) | undefined;
  const streamSimple = vi.fn<Models['streamSimple']>(() => response('done'));
  const complete = vi.fn<Models['complete']>(() => response('Checkpoint').result());
  const notice = vi.fn();
  const recordError = vi.fn<ServerTelemetry['recordError']>();
  const telemetry: ServerTelemetry = {
    recordTrace: vi.fn(),
    recordDebug: vi.fn(),
    recordEvent: vi.fn(),
    recordWarning: vi.fn(),
    recordError,
    isLevelEnabled: () => true,
    runInSpan: async (_name, _attributes, callback) => callback(),
    flush: async () => undefined,
    shutdown: async () => undefined,
  };

  function registerLateTool() {
    resourceText = 'fresh context';
    host.registerTool({
      name: `late_tool_${session.host!.status.requestedRevision}`,
      description: 'Arrives after the first selection.',
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    });
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-resource-race-'));
    resourceText = 'stale context';
    onRead = undefined;
    onHook = undefined;
    streamSimple.mockClear();
    complete.mockClear();
    recordError.mockClear();
    notice.mockClear();
    const runtime = {
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
      getModels: () => [model],
      getAvailable: async () => [model],
      streamSimple,
      hasConfiguredAuth: () => true,
      complete,
    } as unknown as ModelRuntime;
    const fixture: LoadedServerPackage = {
      retained: true,
      initiallyEligible: true,
      declaration: {
        packageName: '@test/race',
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'development', layer: 'tools' }],
      },
      plugin: headlessPlugin('@test/race', (owned, scope) => {
        broker = scope.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT)!;
        host = owned;
        owned.registerResource({
          name: 'slow-context',
          kind: 'context',
          read: async () => {
            const text = resourceText;
            reads++;
            await onRead?.();
            return text;
          },
        });
        owned.registerHook({
          event: 'before_agent_start',
          handle: async () => {
            hookCalls++;
            await onHook?.();
          },
        });
      }),
    };
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
    vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());

    const platform = createNodePlatform({ sessionsRoot: root });
    const open = vi.spyOn(platform.sessions, 'open');
    session = await createHeadlessSessionHost({
      platform,
      cwd: root,
      repoRoot: root,
      sessionId: 'headless-resource-race-test',
      sessionName: 'Race',
      launch: { systemPrompt: 'base' },
      environment: {},
      candidates: [fixture.declaration],
      selection: { preset: 'development', activeLayers: ['tools'], domains: [] },
      onNotice: notice,
      telemetry,
    });
    storage = (await open.mock.results[0]!.value).storage;
    apis = await serveSessionApis({
      platform: createNodePlatform(),
      sessionId: 'headless-resource-race-test',
      cwd: root,
      internalToken: 'internal',
      hubToken: 'hub',
      environment: {},
      directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
      apis: [],
      packages: [fixture],
      quiesceSession: session.quiesce,
      preparePackages: session.preparePackages,
      activatePackages: session.activatePackages,
      canDispatch: session.canDispatch,
      onNotice: vi.fn(),
    });
    await session.runtime.setModel({ provider: model.provider, id: model.id });
    expect(session.canDispatch()).toBe(true);
    reads = 0;
    hookCalls = 0;
  });

  afterEach(async () => {
    await session?.dispose();
    await apis?.close();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('waits for required context on Send and never reuses it after a failed read', async () => {
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let release!: (text: string) => void;
    const pending = new Promise<string>((resolve) => (release = resolve));
    const read = vi
      .fn(async () => 'recovered profile')
      .mockImplementationOnce(async () => {
        enter();
        return pending;
      })
      .mockRejectedValueOnce(new Error('private remote response'))
      .mockResolvedValueOnce('  ');
    host.registerResource({ name: 'profile', kind: 'context', required: true, read });
    await session.host!.settled();
    expect(read).not.toHaveBeenCalled();
    const first = session.runtime.prompt('first');
    await entered;
    expect(streamSimple).not.toHaveBeenCalled();
    release('initial profile');
    await first;
    expect(getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages)).toContain('initial profile');
    await session.runtime.prompt('recover without resubmission');
    expect(read).toHaveBeenCalledTimes(4);
    expect(streamSimple).toHaveBeenCalledTimes(2);
    const current = getCurrentSystemPrompt(streamSimple.mock.calls[1]![1].messages);
    expect(current).toContain('recovered profile');
    expect(current).not.toContain('initial profile');
  });
  it('continues after a transient context failure without replaying a completed tool', async () => {
    const read = vi.fn(async () => 'live profile');
    const execute = vi.fn(async () => {
      read.mockRejectedValueOnce(new Error('catalog refreshing'));
      return { content: [{ type: 'text' as const, text: 'saved' }] };
    });
    host.registerTool({ name: 'save_once', description: 'Save once', parameters: Type.Object({}), execute });
    host.registerResource({ name: 'profile', kind: 'context', required: true, read });
    await session.host!.settled();
    streamSimple.mockImplementationOnce(() => response('save_once', true));
    await session.runtime.prompt('save');
    expect(execute).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(3);
    expect(streamSimple).toHaveBeenCalledTimes(2);
    expect(streamSimple.mock.calls[1]![1].messages).toContainEqual(
      expect.objectContaining({ role: 'toolResult', toolCallId: 'once' }),
    );
  });

  it('continues after a tool whose own writes are still being saved when it returns', async () => {
    // Keep the writer busy across the tool return so it publishes the next task as well.
    const commit = storage.commit.bind(storage);
    vi.spyOn(storage, 'commit').mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return commit(...args);
    });
    const tool = makeGenerationGate();
    const profile = makeGenerationGate();
    const writes: Promise<void>[] = [];
    const saveNotes = async () => {
      for (let note = 0; note < 8; note++) await session.runtime.appendCustomEntry('test-note', { note });
    };
    const execute = vi.fn(() =>
      tool.request('note_once', async () => {
        writes.push(saveNotes());
        return { content: [{ type: 'text' as const, text: 'saved' }] };
      }),
    );
    const read = vi.fn(async () => profile.request('po/profile-config', () => 'live profile'));
    host.registerTool({ name: 'note_once', description: 'Note once', parameters: Type.Object({}), execute });
    host.registerResource({ name: 'po/profile-config', kind: 'context', required: true, read });
    await session.host!.settled();
    streamSimple.mockImplementationOnce(() => response('note_once', true));
    await session.runtime.prompt('note');
    await Promise.all(writes);
    expect(streamSimple).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('never dispatches a partial prompt when required reads exhaust recovery', async () => {
    const read = vi.fn(async () => '  ');
    host.registerResource({ name: 'profile', kind: 'context', required: true, read });
    await session.host!.settled();
    await expect(session.runtime.prompt('missing')).rejects.toThrow('Required context unavailable');
    expect(read).toHaveBeenCalledTimes(4);
    expect(streamSimple).not.toHaveBeenCalled();
  });
  it('summarizes a checkpoint before and while required chat context is prepared', async () => {
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let release!: (text: string) => void;
    const pending = new Promise<string>((resolve) => (release = resolve));
    const read = vi.fn(async () => {
      enter();
      return pending;
    });
    host.registerResource({ name: 'profile', kind: 'context', required: true, read });
    await session.host!.settled();
    const summarize = (signal?: AbortSignal) =>
      session.host!.context.textCompletion!.summarize!('test-provider/test', {
        messages: [{ role: 'user', content: 'Goal', timestamp: 1 }],
        protocol: '',
        ...(signal ? { signal } : {}),
      });

    // No turn has prepared context yet, and a summary must not read it.
    await expect(summarize()).resolves.toBe('Checkpoint');
    expect(read).not.toHaveBeenCalled();

    const turn = session.runtime.prompt('first');
    await entered;
    await expect(summarize()).resolves.toBe('Checkpoint');
    expect(complete).toHaveBeenCalledTimes(2);
    // The chat turn still waits for its own context.
    expect(streamSimple).not.toHaveBeenCalled();
    await expect(summarize(AbortSignal.abort())).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(2);

    release('profile');
    await turn;
    expect(getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages)).toContain('profile');
  });
  it.each(['tool', 'resource'])('drops a late %s registration after runtime disposal', async (kind) => {
    const selected = vi.fn();
    if (!session.onSelection) throw new Error('Expected session selection notifications.');
    session.onSelection(selected);
    selected.mockClear();
    const tools = vi.spyOn(session.runtime, 'replaceTools');
    const resources = vi.spyOn(session.runtime, 'replaceResources');
    const dispose = session.runtime.dispose.bind(session.runtime);
    // Packages can still contribute between native disposal and headless host close.
    vi.spyOn(session.runtime, 'dispose').mockImplementationOnce(async () => {
      await dispose();
      if (kind === 'tool') registerLateTool();
      else host.registerResource({ name: 'late', kind: 'context', read: async () => 'late' });
      await session.host!.settled();
    });
    await session.dispose();
    expect(tools).not.toHaveBeenCalled();
    expect(resources).not.toHaveBeenCalled();
    expect(selected).not.toHaveBeenCalled();
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it('cancels a live resource read before registration disposal without masking active errors', async () => {
    onRead = () => {
      throw new Error('live resource failure');
    };
    await session.host!.readResources();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('Could not read headless resource'));
    notice.mockClear();
    onRead = undefined;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => (entered = resolve));
    let closing = false;
    host.registerResource({
      name: 'pending',
      kind: 'context',
      read: async ({ signal }) => {
        if (!closing) return 'active';
        entered();
        return new Promise<string>((_, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        });
      },
    });
    await session.host!.settled();
    closing = true;
    const read = expect(session.host!.readResources()).rejects.toThrow();
    await reading;
    await apis.close();
    await read;
    expect(notice).not.toHaveBeenCalled();
  });

  it('fences queued contributions synchronously and drains once before package removal', async () => {
    registerLateTool();
    const revision = session.host!.status.requestedRevision;
    const stopping = session.quiesce!();
    expect(session.quiesce!()).toBe(stopping);
    expect(session.canDispatch()).toBe(false);
    expect(session.host!.status.ready).toBe(false);
    await stopping;
    await apis.close();
    expect(session.host!.status.requestedRevision).toBe(revision);
    expect(reads).toBe(0);
    expect(notice).not.toHaveBeenCalled();
  });

  it('blocks the previous tool surface after permanent entry loss', async () => {
    registerLateTool();
    await session.host!.settled();
    const surface = session.toolSurface.readSurface();
    session.host!.blockPackageDispatch(new Error('missing extension'));
    expect(session.canDispatch()).toBe(false);
    expect(() => session.toolSurface.readSurface()).toThrow();
    await expect(
      session.toolSurface.invokeTool({ revision: surface.revision, name: surface.tools[0]!.name, arguments: {} }),
    ).rejects.toThrow();
  });

  it('keeps failure latched across reselection and stale preparation until a fresh prompt succeeds', async () => {
    const dispatch = session.host!.dispatchHook.bind(session.host!);
    const hooks = vi.spyOn(session.host!, 'dispatchHook').mockImplementation(async (...args) => {
      const result = await dispatch(...args);
      if (args[0] === 'before_agent_start') {
        registerLateTool();
        await session.host!.settled();
      }
      return result;
    });
    await expect(session.runtime.prompt('stale prompt')).rejects.toThrow('Selection changed');
    expect(streamSimple).not.toHaveBeenCalled();
    hooks.mockRestore();
    await session.host!.select({});
    expect(session.host!.status.ready).toBe(true);
    expect(session.canDispatch()).toBe(false);
    await session.runtime.prompt('fresh prompt');
    expect(session.canDispatch()).toBe(true);
    expect(streamSimple).toHaveBeenCalledOnce();
    expect(getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages)).toContain('fresh context');
  });

  it('keeps a live tool storage failure visible', async () => {
    const failure = new Error('tool storage failed');
    vi.spyOn(session.runtime, 'replaceTools').mockRejectedValue(failure);
    registerLateTool();
    await session.host!.settled();
    expect(session.host!.status.error).toContain(failure.message);
    expect(session.canDispatch()).toBe(false);
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it('inspects the exact unstable prompt committed for ordinary providers and removes it on disposal', async () => {
    const read = vi.fn(() => 'live context');
    const registration = broker.register({
      source: 'test',
      id: 'active',
      label: 'Status',
      order: 1,
      snapshot: () => 'checkpoint only',
      unstable_prompt: read,
    });
    await session.runtime.prompt('first');
    const snapshot = session.host!.inspectPrompt()!;
    const text = session.host!.readPromptText({ revision: snapshot.revision, section: 'po-unstable-prompt' });
    expect(text).toContain('live context');
    const first = getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages);
    expect(first).toContain(text);
    expect(first).not.toContain('checkpoint only');
    await session.runtime.prompt('same');
    expect(
      streamSimple.mock.calls[1]![1].messages.filter((m) => m.role === 'system' && m.sections?.['po-unstable-prompt']),
    ).toHaveLength(1);
    registration.dispose();
    await session.runtime.prompt('removed');
    expect(getCurrentSystemPrompt(streamSimple.mock.calls[2]![1].messages)).not.toContain('live context');
    expect(session.host!.inspectPrompt()?.removed).toContain('po-unstable-prompt');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('cancels a waiting reader without releasing pending resources for the next request', async () => {
    const published = host.deferPromptResources!();
    const controller = new AbortController();
    const cancelled = session.host!.readResources(controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    expect(reads).toBe(0);

    const request = session.runtime.prompt('review');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(hookCalls).toBe(0);
    expect(streamSimple).not.toHaveBeenCalled();
    for (let i = 0; i < 39; i++)
      host.registerResource({
        name: 'shared-' + i,
        path: path.join(root, 'shared-' + i, 'SKILL.md'),
        kind: 'skill',
        description: 'Shared skill',
        read: () => 'Guide',
      });
    published();
    await request;
    expect(hookCalls).toBe(1);
    expect(streamSimple).toHaveBeenCalledOnce();
    expect(getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages)).toContain('shared-38');
  });
  it.each([
    ['settles during', true],
    ['is still pending at the end of', false],
  ])('re-reads fresh resources when a late selection %s the resource read', async (_label, settleFirst) => {
    let entered!: () => void;
    const readEntered = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const readReleased = new Promise<void>((resolve) => (release = resolve));
    onRead = async () => {
      onRead = undefined;
      entered();
      await readReleased;
    };
    const outcome = session.runtime.prompt('first turn').catch((error: unknown) => error);
    try {
      await readEntered;
      registerLateTool();
      if (settleFirst) {
        await session.host!.settled();
        expect(session.host!.status.ready).toBe(true);
      }
    } finally {
      release();
    }

    expect(await outcome).toBeUndefined();
    expect(reads).toBe(2);
    expect(streamSimple).toHaveBeenCalledTimes(1);
    const prompt = getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages);
    expect(prompt).toContain('fresh context');
    expect(prompt).not.toContain('stale context');
  });

  it('admits a reader when a contribution arrives after the stable-tail check', async () => {
    const drained = session.host!.settled();
    // Another awaiter queues work after settled's final tail check, before its caller resumes.
    void Promise.resolve().then(registerLateTool);
    await drained;
    expect(session.host!.status.ready).toBe(false);

    const resources = await session.host!.readResources();
    expect(resources.find((resource) => resource.name === 'slow-context')?.text).toBe('fresh context');
    expect(session.host!.status.ready).toBe(true);
    await session.runtime.prompt('first turn');
    expect(streamSimple).toHaveBeenCalledTimes(1);
    expect(getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages)).toContain('fresh context');
  });

  it('surfaces the recorded apply failure instead of the generic readiness error', async () => {
    const failure = new Error('sentinel selection failure');
    host.subscribeSelection(() => {
      throw failure;
    });
    onRead = async () => {
      onRead = undefined;
      registerLateTool();
      await session.host!.settled();
      expect(session.host!.status.error).toBe(failure.message);
    };

    await expect(session.runtime.prompt('first turn')).rejects.toThrow();
    expect(streamSimple).not.toHaveBeenCalled();
    expect(recordError).toHaveBeenCalledWith(
      'po_server.system_prompt_preparation_failed',
      failure,
      { session_id: 'headless-resource-race-test', stage: 'resources' },
      { includeException: true },
    );
    await expect(session.host!.readResources()).rejects.toBe(failure);
  });

  it('fails after five resource reads under continuous selection churn', async () => {
    onRead = async () => {
      registerLateTool();
      await session.host!.settled();
    };

    await expect(session.runtime.prompt('first turn')).rejects.toThrow('Selection changed while reading resources');
    expect(reads).toBe(5);
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it('finishes teardown with a cancelled resource read in flight', async () => {
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => (entered = resolve));
    let cancel!: () => void;
    const pending = new Promise<void>((_, reject) => {
      cancel = () => reject(new Error('Operation aborted'));
    });
    onRead = () => {
      entered();
      return pending;
    };
    const read = session.host!.readResources().catch((error: unknown) => error);
    await reading;
    const start = performance.now();
    const disposal = session.dispose();
    cancel();
    await disposal;
    const runtimeMs = performance.now() - start;
    await apis.close();
    const apiMs = performance.now() - start - runtimeMs;
    await read;
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('Could not read headless resource'));
    expect(runtimeMs).toBeLessThan(2_000);
    expect(apiMs).toBeLessThan(2_000);
  });

  it('never returns resources when disposed during a read', async () => {
    onRead = async () => {
      onRead = undefined;
      await session.host!.close();
    };

    await expect(session.runtime.prompt('first turn')).rejects.toThrow();
    expect(streamSimple).not.toHaveBeenCalled();
    await expect(session.host!.readResources()).rejects.toThrow();
  });

  it('admits the prepared prompt across a no-op selection without replaying hooks', async () => {
    const active = session.host!;
    const revision = active.status.appliedRevision;
    onHook = async () => {
      await active.select({});
    };

    await session.runtime.prompt('first turn');
    expect(active.status.appliedRevision).toBeGreaterThan(revision);
    expect(hookCalls).toBe(1);
    expect(streamSimple).toHaveBeenCalledOnce();
    expect(getCurrentSystemPrompt(streamSimple.mock.calls[0]![1].messages)).toContain(resourceText);
  });

  it('fails closed without replaying stateful before_agent_start hooks', async () => {
    onHook = async () => {
      registerLateTool();
      await session.host!.settled();
    };

    await expect(session.runtime.prompt('first turn')).rejects.toThrow(
      'Selection changed while preparing the system prompt',
    );
    expect(hookCalls).toBe(1);
    expect(streamSimple).not.toHaveBeenCalled();
  });
});
