import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { Effect, Path } from 'effect';
import { expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../src/server/directHarnessRuntime';

const model: Model<Api> = {
  id: 'lifecycle-model',
  name: 'Lifecycle scripted model',
  provider: 'test-provider',
  api: 'test-api',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  contextWindow: 65_536,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function reply(): AssistantMessage {
  return {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: 1,
    stopReason: 'stop',
    content: [{ type: 'text', text: 'completed' }],
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

// Workspace-only integration like long-resume: core has no dependency on Task.
it('retention: restart a stalled Task writer after SQLite commit without duplicating 66 inputs or copies', async () => {
  const load = (service: string) =>
    import(
      /* @vite-ignore */ new URL(
        `../../../../../layers/agent/po-task/src/services/${service}/index.ts`,
        import.meta.url,
      ).href
    );
  const { TaskStore } = await load('taskStore');
  const { transcriptDrain } = await load('transcriptDrain');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-task-restart-'));
  const platform = createNodePlatform({
    sessionsRoot: path.join(root, 'sessions'),
    historyOwnership: createHistoryOwnership(),
  });
  const sessionId = 'task-recovery';
  const onFullHistoryRead = vi.fn();
  const streamSimple = vi.fn(() => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message: reply() });
    stream.end();
    return stream;
  });
  const models = {
    streamSimple,
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: () => model,
    getAuth: vi.fn(),
  } as unknown as Models;
  const open = () =>
    createDirectHarnessRuntime({
      cwd: root,
      platform,
      models,
      model,
      sessionId,
      onFullHistoryRead,
      compaction: { enabled: false },
    });
  const invocation = { runExit: Effect.runPromiseExit };
  const storeOptions = {
    fileSystem: platform.env(root),
    hostProcess: process,
    invocation,
    path: Path.make({ ...Effect.runSync(Effect.provide(Path.Path, Path.layer)), ...path }),
    storePath: path.join(root, 'tasks.json'),
  };
  let store = new TaskStore(storeOptions);
  let runtime = await open();
  let owner = new AbortController();
  const report = vi.fn();
  const expected = Array.from({ length: 66 }, (_, i) => `notice ${i}\nexact body`);
  const customType = 'po-task-notify';
  try {
    const conversationId = runtime.conversationId;
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const stalled = vi.fn(async (...args: Parameters<typeof runtime.appendCustomEntryOnce>) => {
      await gate;
      const id = await runtime.appendCustomEntryOnce(...args);
      owner.abort(); // Crash boundary: the transaction committed, but its ack never reached Task.
      return id;
    });
    const kick = transcriptDrain({ invocation, store, sessionId, signal: owner.signal, append: stalled, report });
    for (const [index, content] of expected.entries()) {
      await store.mutate((document: unknown) => ({
        document,
        transcript: { sessionId, conversationId, requestId: `task-${index}`, content, customType, display: true },
        value: true,
      }));
      kick();
      await runtime.prompt(content);
    }
    expect(streamSimple).toHaveBeenCalledTimes(66);
    expect(stalled).toHaveBeenCalledOnce();
    release();
    await stalled.mock.results[0]!.value;
    expect((await store.peekTranscript()).count).toBe(66);
    await runtime.dispose();
    store.dispose();
    store = new TaskStore(storeOptions);
    runtime = await open();
    owner = new AbortController();
    onFullHistoryRead.mockClear();
    transcriptDrain({
      invocation,
      store,
      sessionId,
      signal: owner.signal,
      append: runtime.appendCustomEntryOnce.bind(runtime),
      report,
    })();
    await vi.waitFor(() => expect(store.transcriptCount).toBe(0), { timeout: 30000 });
    expect(await store.peekTranscript()).toBeUndefined();
    expect(report).not.toHaveBeenCalled();
    expect(onFullHistoryRead).not.toHaveBeenCalled();
    owner.abort();
    await runtime.dispose();
    runtime = await open();
    const { entries } = await runtime.readEntries();
    const copies = entries.flatMap((e) => (e.type === 'custom' && e.customType === customType ? [e.data] : []));
    const inputs = entries.flatMap((e) =>
      e.type === 'message' && e.message.role === 'user' ? [e.message.content] : [],
    );
    expect(copies).toEqual(expected.map((content) => ({ content })));
    expect(inputs).toHaveLength(66);
    expect(streamSimple).toHaveBeenCalledTimes(66);
    expect(fs.readdirSync(root).filter((name) => name.startsWith('tasks.json.'))).toEqual([]);
  } finally {
    owner.abort();
    store.dispose();
    await runtime.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
