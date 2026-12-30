import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MemoryStorage } from '@agimon-ai/po-agent';
import type { AgentMessage, DirectHarnessRuntime } from '@agimon-ai/po-core/childRuntime';
import type { PoChildSessionHandle, PoChildSessionRequest } from '@agimon-ai/po-core/childSession';
import { createDirectHarnessRuntime } from '@agimon-ai/po-core/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createRemoteChildSessionServiceProvider,
  forkHistory,
  remoteChildLane,
} from '../src/composition/remoteChildSession';
import type {
  RemoteChild,
  RemoteChildConnector,
  RemoteChildInit,
  RemoteChildRecord,
} from '../src/composition/remoteChildSessionTypes';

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

function assistant(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason,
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

const textOf = (content: unknown) => JSON.stringify(content);

/** Asked to read the note, the model calls `read` once and answers with its result; otherwise it answers `ok`. */
function scriptedModel(target: string) {
  const requests: Context[] = [];
  const streamSimple = vi.fn<Models['streamSimple']>((_model, request) => {
    requests.push(request);
    const stream = createAssistantMessageEventStream();
    const latestFirst = [...request.messages].reverse();
    const task = textOf(latestFirst.find((message) => message.role === 'user')?.content);
    // A provider that refuses the request: the turn ends with an error and no text.
    if (task.includes('provider down')) {
      const error = {
        ...assistant([], 'error'),
        errorMessage: 'OpenAI API error (401): {"code":"expired_secret_key","key":"sk-test-private-provider-detail"}',
      };
      stream.push({ type: 'error', reason: 'error', error });
      stream.end();
      return stream;
    }
    const result = latestFirst.find((message) => message.role === 'toolResult');
    const asked = task.includes('read the note');
    const message = result
      ? assistant(
          [
            {
              type: 'text',
              text: `read: ${result.content.map((part) => (part.type === 'text' ? part.text : '')).join('')}`,
            },
          ],
          'stop',
        )
      : asked
        ? assistant([{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: target } }], 'toolUse')
        : assistant([{ type: 'text', text: 'ok' }], 'stop');
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
    stream.end();
    return stream;
  });
  const models = {
    getModels: () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getAvailable: async () => [model],
    streamSimple,
    getAuth: vi.fn(),
  } as unknown as Models;
  return { models, requests };
}

/**
 * The transport a host provides, in memory. Each child is its own runtime over its own storage, with its own `read`
 * tool: what a child session's packages give it. Only the parent's policy says it may use it.
 */
function memoryConnector(models: Models) {
  const runtimes = new Map<string, DirectHarnessRuntime>();
  const inits = new Map<string, RemoteChildInit>();
  const records = new Map<string, RemoteChildRecord>();
  let ownReads = 0;
  const connector: RemoteChildConnector = {
    async start(init, link) {
      inits.set(init.runId, init);
      const runtime = await createDirectHarnessRuntime({
        platform: createNodePlatform(),
        cwd: init.cwd,
        sessionId: init.runId,
        durableStorage: new MemoryStorage(),
        models,
        model,
        compaction: { enabled: false },
        tools: [
          {
            name: 'read',
            description: 'Read a file.',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } as never,
            async execute(_id, params) {
              ownReads += 1;
              return { content: [{ type: 'text', text: fs.readFileSync((params as { path: string }).path, 'utf8') }] };
            },
          },
        ],
        activeToolNames: [...init.allowedTools],
      });
      runtimes.set(init.runId, runtime);
      return remoteChildLane(runtime, { init, link: () => link, seed: true });
    },
    attach(runId) {
      const refuse = () => Promise.reject(new Error('Only transcripts are read in this test.'));
      return {
        readTranscriptPage: async (request) =>
          (
            await remoteChildLane(runtimes.get(runId)!, { init: inits.get(runId)!, link: () => undefined })
          ).readTranscriptPage(request),
        prompt: refuse,
        steer: refuse,
        abort: refuse,
        release: refuse,
      } satisfies RemoteChild;
    },
    store: {
      list: async () => [...records.values()],
      save: async (record) => void records.set(record.request.runId, structuredClone(record)),
    },
  };
  return { connector, inits, records, runtimes, ownReads: () => ownReads };
}

function request(
  cwd: string,
  task: string,
  source: PoChildSessionRequest['source'] = { kind: 'fresh' },
): PoChildSessionRequest {
  return {
    runId: `run-${Math.random().toString(36).slice(2)}`,
    parentSessionId: 'parent-session',
    scope: { rootSessionId: 'parent-session', scopeKey: 'test' },
    source,
    agent: 'reader',
    task,
    cwd,
    tools: ['read'],
    environment: {},
  };
}

async function settled(handle: PoChildSessionHandle): Promise<string | undefined> {
  return new Promise((resolve) =>
    handle.subscribe((event) => {
      if (event.state === 'completed' || event.state === 'failed') resolve(`${event.state}: ${event.message}`);
    }),
  );
}

const roots: string[] = [];
const disposables: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function setup(configure?: (connector: RemoteChildConnector) => void, deniedTools: string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-child-'));
  roots.push(root);
  const note = path.join(root, 'note.txt');
  fs.writeFileSync(note, 'shared workspace file');
  const { models, requests } = scriptedModel(note);
  const parent = await createDirectHarnessRuntime({
    platform: createNodePlatform({ homeDirectory: root }),
    cwd: root,
    durableStorage: new MemoryStorage(),
    models,
    model,
    compaction: { enabled: false },
  });
  const transport = memoryConnector(models);
  configure?.(transport.connector);
  const provider = createRemoteChildSessionServiceProvider(
    { runtime: parent, cwd: root, parentTools: () => ({ tools: [], allows: (name) => !deniedTools.includes(name) }) },
    transport.connector,
  );
  disposables.push(
    () => provider.close(),
    () => parent.dispose(),
    async () => Promise.all([...transport.runtimes.values()].map((runtime) => runtime.dispose())),
  );
  return { root, requests, parent, provider, ...transport };
}

describe('remote child sessions', () => {
  it('reads only the matching delegated record after reopening, without starting or attaching a child', async () => {
    const { root, parent, provider, connector, records } = await setup();
    const key = { delegationId: 'approved', parentGeneration: 4 };
    const run = { ...request(root, 'hello'), agent: 'remote-child', tools: [], meta: key };
    const service = provider.get();
    expect(service.harnessSessionId).toBe(parent.sessionId);
    const handle = await service.start(run);
    expect(await service.delegatedRun(run.runId, run.parentSessionId, key)).toEqual({ state: 'running' });
    await expect(settled(handle)).resolves.toBe('completed: ok');
    await service.markReported!(run.runId);
    await provider.close();
    expect(await service.delegatedRun(run.runId, run.parentSessionId, key)).toBeUndefined();
    const start = vi.spyOn(connector, 'start');
    const attach = vi.spyOn(connector, 'attach');
    const reopened = createRemoteChildSessionServiceProvider({ runtime: parent, cwd: root }, connector);
    disposables.push(() => reopened.close());
    const read = reopened.get().delegatedRun;
    expect(await read(run.runId, run.parentSessionId, key)).toEqual({ state: 'completed', answer: 'ok' });
    expect(await read(run.runId, 'other', key)).toBeUndefined();
    expect(await read(run.runId, run.parentSessionId, { ...key, parentGeneration: 5 })).toBeUndefined();
    expect(await read(run.runId, run.parentSessionId, { ...key, delegationId: 'other' })).toBeUndefined();
    expect(await read('unknown', run.parentSessionId, key)).toBeUndefined();
    for (const state of ['failed', 'stopped'] as const) {
      records.set(run.runId, { request: run, reported: { state, message: 'secret-canary' } });
      expect(await read(run.runId, run.parentSessionId, key)).toEqual({ state });
    }
    records.set(run.runId, {
      request: { ...run, agent: 'reader' },
      reported: { state: 'completed', message: 'secret-canary' },
    });
    expect(await read(run.runId, run.parentSessionId, key)).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });

  it('notifies thread waiters on discovery and close, and removes cancelled watchers', async () => {
    const { root, provider } = await setup();
    await provider.get().finished!();
    const run = request(root, 'read the note');
    const ready = vi.fn();
    const cancelled = vi.fn();
    const closing = vi.fn();
    const broken = () => {
      throw new Error('broken thread listener');
    };
    provider.get().watchThread(run.runId, broken);
    provider.get().watchThread(run.runId, ready);
    provider.get().watchThread(run.runId, cancelled)?.();
    provider.get().watchThread('another-run', broken);
    provider.get().watchThread('not-yet-started', closing);
    const handle = await provider.get().start(run);
    expect(ready).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
    await settled(handle);
    await provider.close();
    expect(closing).toHaveBeenCalledOnce();
    expect(provider.get().watchThread('later', vi.fn())).toBeUndefined();
  });

  it('retries failed startup discovery through the journal polling fallback', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { root, provider, records, connector } = await setup((connector) => {
        const list = connector.store.list;
        vi.spyOn(connector.store, 'list')
          .mockRejectedValueOnce(new Error('temporary store failure'))
          .mockImplementation(list);
      });
      const run = request(root, 'persisted run');
      records.set(run.runId, { request: run, reported: { state: 'completed', endedAt: 1 } });
      expect(provider.get().watchThread(run.runId, vi.fn())).toBeUndefined();
      await vi.waitFor(() => expect(provider.get().thread(run.runId)).toBeDefined());
      expect(connector.store.list).toHaveBeenCalledTimes(2);
    } finally {
      warning.mockRestore();
    }
  });

  it('runs the child on its own tools under the parent policy, and the parent keeps only the run record', async () => {
    const { root, provider, inits, records, ownReads } = await setup();
    const service = provider.get();
    const run = request(root, 'read the note');
    const handle = await service.start(run);

    // A thread view follows the child's live state while the run works, and only pages once it finished.
    const live = provider.get().thread(run.runId)?.state;
    expect(live).toBeDefined();
    await expect(settled(handle)).resolves.toBe('completed: read: shared workspace file');
    expect(JSON.stringify(live?.value)).toContain('read: shared workspace file');
    expect(provider.get().thread(run.runId)?.state).toBeUndefined();
    expect(ownReads()).toBe(1);
    // The policy names the tool; no tool body crosses, and the child inherits the parent's model.
    expect(inits.get(run.runId)).toMatchObject({
      allowedTools: ['read'],
      parentTools: [],
      intercom: false,
      model: { provider: model.provider, id: model.id },
    });
    expect(inits.get(run.runId)?.history).toBeUndefined();
    expect(records.get(run.runId)?.request).toMatchObject({ agent: 'reader', task: 'read the note' });
    expect(await service.stored?.()).toEqual([expect.objectContaining({ settled: false })]);

    await service.markReported?.(run.runId);
    expect(records.get(run.runId)?.reported).toMatchObject({
      state: 'completed',
      message: 'read: shared workspace file',
    });
    // A session rebuilt from storage lists the run again from its record.
    expect(await service.finished?.()).toMatchObject([
      { request: { runId: run.runId, agent: 'reader' }, state: 'completed', summary: 'read: shared workspace file' },
    ]);
    expect((await service.finished?.())?.[0]?.endedAt).toBeGreaterThanOrEqual(records.get(run.runId)!.startedAt!);
    expect(await service.reported?.(run.runId)).toEqual({ agent: 'reader', task: 'read the note', state: 'completed' });
    expect(await service.stored?.()).toEqual([]);

    const page = await provider.get().thread(run.runId)!.readTranscriptPage({ limit: 20 });
    expect(JSON.stringify(page)).toContain('read: shared workspace file');
  });

  it('keeps the effective model and excludes denied tools from remote child initialization', async () => {
    const { root, provider, inits } = await setup(undefined, ['edit']);
    const run = {
      ...request(root, 'hello'),
      tools: ['read', 'edit', 'write'],
      excludeTools: ['write'],
      model: 'configured/reviewer:high',
    };
    const handle = await provider.get().start(run);
    await expect(settled(handle)).resolves.toBe('completed: ok');
    expect(inits.get(run.runId)).toMatchObject({
      model: { provider: 'configured', id: 'reviewer' },
      thinking: 'high',
      allowedTools: ['read'],
      parentTools: [],
    });
  });

  it('forks by passing the parent context as JSON, which the child model then sees', async () => {
    const { root, parent, provider, inits, requests } = await setup();
    await parent.prompt('parent-history-marker');
    const run = request(root, 'continue from here', { kind: 'fork' });
    await expect(settled(await provider.get().start(run))).resolves.toBe('completed: ok');

    expect(JSON.stringify(inits.get(run.runId)?.history)).toContain('parent-history-marker');
    const childRequest = [...requests].reverse().find((entry) => textOf(entry.messages).includes('continue from here'));
    expect(textOf(childRequest?.messages)).toContain('parent-history-marker');
  });

  it('reports a safe model failure in the live event and persisted outcome', async () => {
    const { root, provider, records } = await setup();
    const run = request(root, 'provider down');
    const handle = await provider.get().start(run);
    const message = 'The model could not complete this response. Check the provider connection and try again.';
    await expect(settled(handle)).resolves.toBe(`failed: ${message}`);
    await provider.get().markReported?.(run.runId);
    expect(records.get(run.runId)?.reported).toMatchObject({ state: 'failed', message });
    expect(await provider.get().finished?.()).toMatchObject([{ state: 'failed', summary: message }]);
    expect(JSON.stringify(records.get(run.runId)?.reported)).not.toContain('sk-test-private-provider-detail');
  });

  it('preserves non-model child startup errors', async () => {
    const { root, provider, connector } = await setup();
    connector.start = async () => {
      throw new Error('The child workspace is unavailable.');
    };
    await expect(provider.get().start(request(root, 'continue'))).rejects.toThrow(
      'The child workspace is unavailable.',
    );
  });

  it('does not start a remote child if its caller cancels while the run record is saved', async () => {
    const { root, provider, connector, records } = await setup();
    const run = request(root, 'do not launch');
    const controller = new AbortController();
    const start = vi.spyOn(connector, 'start');
    const save = connector.store.save;
    connector.store.save = async (record) => {
      await save(record);
      controller.abort(new Error('Launch cancelled'));
    };
    const service = provider.get();
    await expect(service.start(run, controller.signal)).rejects.toThrow('Launch cancelled');
    expect(start).not.toHaveBeenCalled();
    expect(records.get(run.runId)?.reported?.state).toBe('failed');
    expect(await service.stored?.()).toEqual([]);
  });
  it('drops tool calls still waiting on a result from a fork, such as the one starting the run', () => {
    const call = (id: string) => ({ type: 'toolCall', id, name: 'subagent', arguments: {} });
    const history = forkHistory([
      { role: 'user', content: 'hi', timestamp: 0 },
      assistant([call('answered') as never], 'toolUse'),
      { role: 'toolResult', toolCallId: 'answered', toolName: 'subagent', content: [], isError: false, timestamp: 0 },
      assistant([{ type: 'text', text: 'starting' }, call('pending') as never], 'toolUse'),
      assistant([call('alone') as never], 'toolUse'),
    ] as AgentMessage[]);
    expect(JSON.stringify(history)).toContain('answered');
    expect(JSON.stringify(history)).toContain('starting');
    expect(JSON.stringify(history)).not.toContain('pending');
    expect(history).toHaveLength(4);
  });
});
