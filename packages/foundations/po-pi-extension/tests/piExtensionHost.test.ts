import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { MemoryStorage } from '@agimon-ai/po-agent';
import type { PoAsyncContextService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { contextTokensOf } from '@agimon-ai/po-core/piExtensionSupport';
import type { AgentMessage, Entry, HarnessEvent, HookMap } from '@agimon-ai/po-core/piExtensionSupport';
import { createDirectHarnessRuntime } from '@agimon-ai/po-core/server';
import type { DirectHarnessRuntime } from '@agimon-ai/po-core/server';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { createAssistantMessageEventStream, type Models, type Model, type Api } from '@earendil-works/pi-ai';
import type { Extension, LoadExtensionsResult, RegisteredTool, SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  createExtensionRuntime,
  ExtensionRunner,
  initTheme,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Effect, Exit, Scope } from 'effect';
import { Type } from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPiExtensionHost, createScopedPiExtensionSupport } from '../src/services/piExtensionHost';
import { bridgedSessionSync, createBridgedSessionManager } from '../src/services/piExtensionHost/bridgedSessionManager';
import { createHeadlessUiContext, resolveDefaultTheme } from '../src/services/piExtensionHost/headlessUiContext';
import { createHostActions } from '../src/services/piExtensionHost/hostActions';
import { createHostEvents } from '../src/services/piExtensionHost/hostEvents';
import { loadPiSkills, toHarnessCompactResult } from '../src/services/piExtensionHost/hostHelpers';
import { createPiExtensionHostState } from '../src/services/piExtensionHost/hostState';
import { preloadPiExtensions, resolveProviderPackageEntries } from '../src/services/piExtensionHost/providerExtensions';
import { toPiSessionEntry } from '../src/services/piSessionEntries';

const hostPath = createNodePlatform().path!;
const asyncContext: PoAsyncContextService = {
  create<T>() {
    const storage = new AsyncLocalStorage<T>();
    return {
      run<R>(value: T, fn: () => R) {
        return storage.run(value, fn);
      },
      current: () => storage.getStore(),
    };
  },
};
const providerPaths = { path: hostPath, toFileUrl: (entry: string) => Effect.runPromise(hostPath.toFileUrl(entry)) };
const CREATED_AT = 1_700_000_000_000;
// Fixture paths are absolute, so the reader's cwd does not matter.
const files = new NodeExecutionEnv({ cwd: tmpdir() });

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-extension-host-'));
  temporaryRoots.push(root);
  return root;
}

interface StubRuntime {
  runtime: DirectHarnessRuntime;
  appended: { customType: string; data: unknown }[];
  emit(event: HarnessEvent): Promise<void>;
  readEntries: ReturnType<typeof vi.fn<DirectHarnessRuntime['readEntries']>>;
  readEntriesFrom: ReturnType<typeof vi.fn<DirectHarnessRuntime['readEntriesFrom']>>;
}

function stubRuntime(entries: Entry[], options?: { parentSessionId?: string; failWrites?: boolean }): StubRuntime {
  const appended: { customType: string; data: unknown }[] = [];
  let nextEntryId = 1;
  let listener: ((event: HarnessEvent, context: never) => void | Promise<void>) | undefined;
  const readEntries = vi.fn(async () => ({ entries, leafId: entries.at(-1)?.id ?? null }));
  const readEntriesFrom = vi.fn(async (seq: number) => ({
    entries: entries.filter((entry) => entry.seq >= seq),
    leafId: entries.at(-1)?.id ?? null,
  }));
  const runtime = {
    sessionId: 'session-1',
    conversationId: '1',
    readSessionIdentity: async () => ({
      id: 'session-1',
      createdAt: CREATED_AT,
      parentSessionId: options?.parentSessionId ?? '',
    }),
    readSessionMetadata: async () => ({ workspaceRoot: '/workspace/project' }),
    hasHeadMarker: vi.fn(async () => false),
    readEntries,
    readEntriesFrom,
    // The mutable fixture branch stands in for documents already maintained by the durable writer.
    readResumeStatistics: vi.fn(async () => {
      const first = entries.find((entry) =>
        toPiSessionEntry(entry, entry.type === 'compaction' ? entry.firstKeptEntryId : undefined),
      );
      const latest = entries.findLast((entry) => entry.type === 'message' && entry.message.role === 'assistant');
      return {
        complete: true,
        firstPiEntry: first ? { id: first.id, seq: first.seq } : null,
        hasContextBoundary: entries.some((entry) => entry.type === 'compaction'),
        contextTokens:
          latest?.type === 'message' && latest.message.role === 'assistant'
            ? contextTokensOf(latest.message.usage, latest.message.provider)
            : null,
      };
    }),
    readCustomSnapshots: vi.fn(async () => {
      const pins = new Map<string, Entry>();
      for (const entry of entries) if (entry.type === 'custom') pins.set(entry.customType, entry);
      return [...pins.values()];
    }),
    scanEntries: async (
      query: Parameters<DirectHarnessRuntime['scanEntries']>[0],
      limit: number,
      cursor: Parameters<DirectHarnessRuntime['scanEntries']>[2],
    ) => {
      // Legacy fixtures use descriptive IDs; the projected protocol identity remains that ID.
      const rows = (query.order === 'ascending' ? [...entries] : [...entries].reverse()).filter(
        (entry) => query.maxEntryId === undefined || Number(entry.id) <= query.maxEntryId,
      );
      const offset = Number(cursor ?? 0);
      return {
        items: rows.slice(offset, offset + limit).map((entry) => ({ id: entry.id, kind: 'po.entry', data: entry })),
        ...(offset + limit < rows.length ? { next: String(offset + limit) } : {}),
      };
    },
    submitUserPrompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    submitPrompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    submitInternalMessage: vi.fn(async () => ({ settled: Promise.resolve() })),
    admitMessage: vi.fn(async () => ({ settled: Promise.resolve() })),
    appendMessage: vi.fn(async () => 'message-1'),
    dispatchCommand: vi.fn(async () => true),
    followUp: vi.fn(async () => undefined),
    steer: vi.fn(async () => undefined),
    readState: async () => ({ pendingMessageCount: 0 }),
    readLifecycle: async () => ({ revision: 0, operation: null, paused: false, queue: [] }),
    onPresentationFrame: () => () => undefined,
    appendCustomEntry: async (customType: string, data: unknown) => {
      if (options?.failWrites === true) throw new Error('storage is quarantined');
      appended.push({ customType, data });
      const entry: Entry = {
        type: 'custom',
        id: `appended-${nextEntryId++}`,
        parentId: entries.at(-1)?.id ?? null,
        seq: (entries.at(-1)?.seq ?? 0) + 1,
        timestamp: CREATED_AT,
        customType,
        data: data as never,
      };
      entries.push(entry);
      await listener?.({ type: 'entry_appended', lane: 'main', entry }, undefined as never);
      return entry.id;
    },
    onEvent: (next: typeof listener) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as DirectHarnessRuntime;
  return {
    runtime,
    appended,
    readEntries,
    readEntriesFrom,
    async emit(event) {
      if (event.type === 'entry_appended') {
        if (!entries.some((entry) => entry.id === event.entry.id)) entries.push(event.entry);
      }
      await listener?.(event, undefined as never);
    },
  };
}

beforeEach(() => {
  vi.stubEnv('HOME', temporaryRoot());
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    // The settings and model runtimes can still be flushing files into the root as it is
    // removed; retrying covers the ENOTEMPTY that race produces on slower CI disks.
    if (root !== undefined) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/** A provider extension, as a local package directory with a Pi manifest. */
const PROVIDER_EXTENSION = `export function registerTestProvider(pi) {
  pi.registerProvider('settings-bridge', {
    baseUrl: 'settings-bridge',
    apiKey: 'not-used',
    api: 'settings-bridge',
    models: [{ id: 'bridge-model', name: 'Bridge Model', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
    streamSimple: () => { throw new Error('not streamed in tests'); },
  });
}
export { registerTestProvider as default };
`;

function writeSettingsFixture(): { cwd: string; agentDir: string; packageEntry: string; packages: string[] } {
  const cwd = temporaryRoot();
  const agentDir = temporaryRoot();
  const packageDir = path.join(agentDir, 'local', 'provider-package');
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({ name: 'provider-package', pi: { extensions: ['./index.mjs'] } }),
  );
  writeFileSync(path.join(packageDir, 'index.mjs'), PROVIDER_EXTENSION);
  // An auto-discovered extension is Pi's own loading path, not a package.
  mkdirSync(path.join(agentDir, 'extensions'));
  writeFileSync(
    path.join(agentDir, 'extensions', 'auto.mjs'),
    'export function auto() {}\nexport { auto as default };\n',
  );
  return {
    cwd,
    agentDir,
    packageEntry: path.join(packageDir, 'index.mjs'),
    packages: [packageDir, 'npm:@po-test/not-installed-provider'],
  };
}

describe('resolveProviderPackageEntries', () => {
  it('returns only the extensions of the configured provider packages', async () => {
    const { cwd, agentDir, packageEntry, packages } = writeSettingsFixture();
    expect(await resolveProviderPackageEntries({ cwd, agentDir, packages })).toEqual([packageEntry]);
  });

  it('loads a local entry file listed directly', async () => {
    const { cwd, agentDir, packageEntry } = writeSettingsFixture();
    expect(await resolveProviderPackageEntries({ cwd, agentDir, packages: [packageEntry] })).toEqual([packageEntry]);
  });

  it('loads nothing when no provider packages are configured', async () => {
    const { cwd, agentDir } = writeSettingsFixture();
    expect(await resolveProviderPackageEntries({ cwd, agentDir, packages: undefined })).toEqual([]);
    expect(existsSync(path.join(agentDir, 'settings.json'))).toBe(false);
  });

  it('skips a package that is not installed instead of installing it', async () => {
    const { cwd, agentDir, packages } = writeSettingsFixture();
    const notices: string[] = [];
    await resolveProviderPackageEntries({
      cwd,
      agentDir,
      packages,
      onNotice: (message: string) => notices.push(message),
    });
    expect(notices).toEqual([expect.stringContaining('@po-test/not-installed-provider is not installed')]);
    expect(existsSync(path.join(agentDir, 'npm'))).toBe(false);
  });

  it('starts vanilla Pi extensions without requiring a Po extension runner host', async () => {
    const { cwd, agentDir, packageEntry } = writeSettingsFixture();
    const started = path.join(agentDir, 'started');
    writeFileSync(
      packageEntry,
      PROVIDER_EXTENSION.replace(
        '  pi.registerProvider',
        `  pi.on('session_start', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(${JSON.stringify(started)}, 'started');
  });
  pi.registerProvider`,
      ),
    );
    const models = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    });
    const preload = await preloadPiExtensions({
      ...providerPaths,
      files,
      cwd,
      agentDir,
      models,
      extensionPaths: [packageEntry],
    });
    initTheme(undefined, false);
    const host = createPiExtensionHost(
      {
        files,
        cwd,
        agentDir,
        models,
        settings: SettingsManager.inMemory(),
        runtime: stubRuntime([]).runtime,
        preload,
        getModel: () => undefined,
        getThinkingLevel: () => 'off',
        client: () => undefined,
      },
      asyncContext,
    );
    try {
      await host.load();
      expect(existsSync(started)).toBe(true);
      expect(host.getService('po/runtime')).toBeUndefined();
    } finally {
      await host.shutdown();
    }
  });

  it('does not import a bridge when its host invocation is interrupted', async () => {
    const cwd = temporaryRoot();
    const entry = path.join(cwd, 'bridge.mjs');
    writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-claude-bridge' }));
    writeFileSync(entry, "throw new Error('unexpected import');");
    const runExit = vi.fn(async () => Exit.interrupt());
    const support = createScopedPiExtensionSupport({ runExit, runCleanup: Effect.runPromise }, hostPath, asyncContext);
    const notices: string[] = [];
    await support.preload({
      cwd,
      agentDir: cwd,
      models: await ModelRuntime.create({ refreshOnCreate: false }),
      files,
      extensionPaths: [entry],
      onNotice: (message) => notices.push(message),
    });
    expect(runExit).toHaveBeenCalledOnce();
    expect(notices).toEqual([expect.stringMatching(/interrupt/i)]);
    await support.dispose();
  });

  it('mounts the installed Antigravity provider with host admission before Pi binding', async () => {
    const cwd = temporaryRoot();
    const agentDir = temporaryRoot();
    const models = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    });
    const preload = await preloadPiExtensions({
      ...providerPaths,
      files,
      cwd,
      agentDir,
      models,
      extensionPaths: [path.resolve(import.meta.dirname, '../../../utils/po-antigravity-bridge/dist/index.mjs')],
      antigravity: {
        homeDirectory: agentDir,
        processPool: { acquire: async () => undefined },
        resolveSessionContext: () => undefined,
        onDisposeSession: () => {
          throw new Error('unexpected admission');
        },
      },
    });
    expect(preload?.errors).toEqual([]);
    const model = models.getModel('antigravity-bridge', 'gemini-4-neon');
    expect(model?.api).toBe('antigravity-bridge');
    expect(preload?.runtime.pendingProviderRegistrations).toHaveLength(0);
  });

  it('preloads the installed Claude bridge with host cwd for config and provider', async () => {
    const cwd = temporaryRoot();
    const agentDir = temporaryRoot();
    const originalCwd = process.cwd();
    mkdirSync(path.join(cwd, '.pi'));
    writeFileSync(
      path.join(cwd, '.pi', 'claude-bridge.json'),
      JSON.stringify({
        askClaude: { name: 'HostScopedClaude' },
        provider: { plan: 'max' },
      }),
    );
    const entry = path.resolve(import.meta.dirname, '../../../utils/po-claude-bridge/dist/index.mjs');
    const models = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    });
    const notices: string[] = [];
    const preload = await preloadPiExtensions({
      ...providerPaths,
      files,
      cwd,
      agentDir,
      models,
      extensionPaths: [entry],
      onNotice: (notice) => notices.push(notice),
    });
    expect(notices).toEqual([]);
    expect(preload?.errors).toEqual([]);
    expect(preload?.extensions).toHaveLength(1);
    expect([...preload!.extensions[0]!.tools.keys()]).toEqual(['HostScopedClaude']);
    expect((await models.getAvailable()).some((model) => model.provider === 'claude-bridge')).toBe(true);
    expect(process.cwd()).toBe(originalCwd);
  });

  it('registers a settings package provider on the model runtime', async () => {
    const { cwd, agentDir, packages } = writeSettingsFixture();
    const models = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    });
    await preloadPiExtensions({
      ...providerPaths,
      files,
      cwd,
      agentDir,
      models,
      extensionPaths: await resolveProviderPackageEntries({ cwd, agentDir, packages }),
    });
    const available = await models.getAvailable();
    expect(available.map((model) => `${model.provider}/${model.id}`)).toContain('settings-bridge/bridge-model');
  });

  it('reports broken settings packages before skipping an empty bridge', async () => {
    const { cwd, agentDir, packageEntry } = writeSettingsFixture();
    writeFileSync(packageEntry, "throw new Error('broken settings package');");
    const notices: string[] = [];
    const models = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    });
    const preload = await preloadPiExtensions({
      ...providerPaths,
      files,
      cwd,
      agentDir,
      models,
      extensionPaths: [packageEntry],
      onNotice: (notice) => notices.push(notice),
    });
    const { runtime, readEntries } = stubRuntime([]);
    const host = createPiExtensionHost(
      {
        files,
        cwd,
        agentDir,
        models,
        settings: SettingsManager.inMemory(),
        runtime,
        preload,
        getModel: () => undefined,
        getThinkingLevel: () => 'off',
        client: () => undefined,
      },
      asyncContext,
    );
    await host.load();
    expect(notices).toEqual([expect.stringContaining('broken settings package')]);
    expect(preload?.extensions).toEqual([]);
    expect(readEntries).not.toHaveBeenCalled();
    await host.shutdown();
  });

  it('does not discover ambient extensions when loading a settings package', async () => {
    const { cwd, agentDir, packageEntry } = writeSettingsFixture();
    const ambient = path.join(agentDir, 'extensions');
    mkdirSync(ambient, { recursive: true });
    writeFileSync(path.join(ambient, 'ambient.mjs'), "throw new Error('ambient extension loaded');");
    const models = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    });
    const preload = await preloadPiExtensions({
      ...providerPaths,
      files,
      cwd,
      agentDir,
      models,
      extensionPaths: [packageEntry],
    });
    expect(preload?.errors).toEqual([]);
    expect(preload?.extensions).toHaveLength(1);
  });

  it('caches factories but creates fresh extension instances for each preload', async () => {
    const { cwd, agentDir, packageEntry } = writeSettingsFixture();
    const models = await ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    });
    const options = { ...providerPaths, cwd, agentDir, models, extensionPaths: [packageEntry], files };
    const first = await preloadPiExtensions(options);
    const second = await preloadPiExtensions(options);
    expect(first?.extensions).toHaveLength(1);
    expect(second?.extensions).toHaveLength(1);
    expect(first?.runtime).not.toBe(second?.runtime);
    expect(first?.extensions[0]).not.toBe(second?.extensions[0]);
  });
});

describe('createBridgedSessionManager', () => {
  it('hydrates the manager from the harness session instead of opening a second connection', async () => {
    const entries: Entry[] = [
      {
        type: 'message',
        id: 'entry-1',
        parentId: null,
        seq: 1,
        timestamp: CREATED_AT,
        message: { role: 'user', content: 'hello', timestamp: CREATED_AT },
      },
    ];
    const { runtime } = stubRuntime(entries);

    const manager = await createBridgedSessionManager(runtime, '/fallback');

    expect(manager.getSessionId()).toBe('session-1');
    // inMemory never touches disk, so there is no second SQLite connection and no second lease.
    expect(manager.getSessionFile()).toBeUndefined();
    expect(manager.getHeader()).toMatchObject({ type: 'session', id: 'session-1', cwd: '/workspace/project' });
    expect(manager.getEntries()[0]).toMatchObject({ type: 'message', id: 'entry-1', parentId: null });
  });

  it('mirrors an extension-authored custom entry back through the harness', async () => {
    const { runtime, appended } = stubRuntime([]);
    const manager = await createBridgedSessionManager(runtime, '/fallback');

    manager.appendCustomEntry('team.handoff', { to: 'reviewer' });

    expect(appended).toEqual([{ customType: 'team.handoff', data: { to: 'reviewer' } }]);
  });

  it('mirrors a Pi-only entry type under the reserved prefix', async () => {
    const { runtime, appended } = stubRuntime([]);
    const manager = await createBridgedSessionManager(runtime, '/fallback');

    manager.appendModelChange('anthropic', 'claude');

    expect(appended).toHaveLength(1);
    expect(appended[0]?.customType).toBe('pi.model_change');
  });

  it('does not mirror agent-loop entries back, which would double-record them', async () => {
    const { runtime, appended } = stubRuntime([]);
    const manager = await createBridgedSessionManager(runtime, '/fallback');

    manager.appendMessage({ role: 'user', content: 'hello', timestamp: CREATED_AT });

    expect(appended).toEqual([]);
  });

  it('reports a failed mirror through onNotice rather than rejecting unhandled', async () => {
    const { runtime } = stubRuntime([], { failWrites: true });
    const onNotice = vi.fn();
    const manager = await createBridgedSessionManager(runtime, '/fallback', onNotice);

    manager.appendCustomEntry('team.handoff', { to: 'reviewer' });
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));

    expect(onNotice.mock.calls[0]?.[0]).toContain('storage is quarantined');
  });

  it('keeps the entry in Pi-visible history even when the mirror fails', async () => {
    const { runtime } = stubRuntime([], { failWrites: true });
    const manager = await createBridgedSessionManager(runtime, '/fallback', () => {});

    manager.appendCustomEntry('team.handoff', { to: 'reviewer' });

    expect(manager.getEntries().at(-1)).toMatchObject({ type: 'custom', customType: 'team.handoff' });
  });

  it('carries the parent session through to the Pi header', async () => {
    const { runtime } = stubRuntime([], { parentSessionId: 'session-0' });
    const manager = await createBridgedSessionManager(runtime, '/fallback');

    expect(manager.getHeader()).toMatchObject({ type: 'session', parentSession: 'session-0' });
  });
});

describe('windowed Pi mirrors', () => {
  const user: AgentMessage = { role: 'user', content: 'kept', timestamp: CREATED_AT };
  const message = (id: number): Entry => ({
    ...messageEntry(String(id), user, id > 1 ? String(id - 1) : null),
    seq: id,
  });
  const custom = (id: number, customType: string): Extract<Entry, { type: 'custom' }> => ({
    ...message(id),
    type: 'custom',
    customType,
    data: { version: id },
  });
  it('matches durable custom acknowledgements like native strict equality', async () => {
    for (const [local, durable] of [
      [
        { a: [null, NaN, { b: true }], c: 'v' },
        { c: 'v', a: [null, NaN, { b: true }] },
      ],
      [{ n: -0 }, { n: 0 }],
      [{ missing: undefined }, {}],
      [
        [1, 2],
        [2, 1],
      ],
      [Array(1), [undefined]],
      [[], {}],
      [Object.create(null), {}],
      [{ ['__proto__']: 1 }, { constructor: 1 }],
      [{ [Symbol('a')]: true }, {}],
    ]) {
      const manager = await createBridgedSessionManager(stubRuntime([]).runtime, '/workspace/project');
      manager.appendCustomEntry('local', local);
      bridgedSessionSync.get(manager)!.append({ ...custom(1, 'local'), data: durable });
      expect(manager.getEntries()).toHaveLength(isDeepStrictEqual(local, durable) ? 1 : 2);
    }
  });
  const compact = (id: number, kept?: number, count = 0): Entry => ({
    ...message(id),
    type: 'compaction',
    summary: `summary-${id}`,
    tokensBefore: 100,
    fromHook: false,
    retainedTail: Array.from({ length: count }, () => user),
    ...(kept === undefined ? {} : { firstKeptEntryId: String(kept) }),
  });
  it.each([true, false])(
    'loads only active context without pin or usage scans (snapshot coverage=%s)',
    async (complete) => {
      const entries = [custom(1, 'extension-owned'), ...Array.from({ length: 240 }, (_, index) => message(index + 2))];
      const stub = stubRuntime(entries);
      if (!complete) {
        vi.spyOn(stub.runtime, 'readResumeStatistics').mockResolvedValue(undefined);
        vi.spyOn(stub.runtime, 'readCustomSnapshots').mockResolvedValue([]);
      }
      const scan = vi.spyOn(stub.runtime, 'scanEntries');
      const manager = await createBridgedSessionManager(stub.runtime, '/workspace/project');
      expect(manager.getBranch().at(-1)?.id).toBe('241');
      expect(stub.readEntriesFrom).toHaveBeenCalledExactlyOnceWith(0);
      expect(stub.readEntries).not.toHaveBeenCalled();
      expect(scan).not.toHaveBeenCalled();
      expect(stub.runtime.hasHeadMarker).toHaveBeenCalledTimes(complete ? 0 : 1);
    },
  );

  it('preserves legacy canonical compaction boundaries without restoring unavailable older pins', async () => {
    const entries = [custom(1, 'extension-state'), message(2), message(3), compact(4, undefined, 1), message(5)];
    const stub = stubRuntime(entries);
    vi.spyOn(stub.runtime, 'readResumeStatistics').mockResolvedValue(undefined);
    vi.spyOn(stub.runtime, 'readCustomSnapshots').mockResolvedValue([]);
    vi.spyOn(stub.runtime, 'hasHeadMarker').mockResolvedValue(true);
    const scan = vi.spyOn(stub.runtime, 'scanEntries');
    const manager = await createBridgedSessionManager(stub.runtime, '/workspace/project');
    const full = await createBridgedSessionManager(stub.runtime, '/workspace/project', undefined, entries);
    expect(manager.buildSessionContext()).toEqual(full.buildSessionContext());
    expect(manager.getBranch().map((entry) => entry.id)).toEqual(['3', '4', '5']);
    expect(manager.getEntry('1')).toBeUndefined();
    expect(stub.readEntriesFrom).toHaveBeenCalledExactlyOnceWith(3);
    expect(scan).toHaveBeenCalledWith({ order: 'ascending' }, 1, undefined, BACKGROUND_CONTEXT);
  });

  const fixtures: { name: string; entries: Entry[]; expected: string[] }[] = [
    { name: 'no compaction', entries: [custom(1, 'state'), message(2), message(3)], expected: ['1', '2', '3'] },
    {
      name: 'explicit retained boundary',
      entries: [custom(1, 'state'), message(2), message(3), compact(4, 3), message(5)],
      expected: ['1', '3', '4', '5'],
    },
    {
      name: 'legacy retained tail',
      entries: [custom(1, 'state'), message(2), message(3), compact(4, undefined, 1), message(5)],
      expected: ['1', '3', '4', '5'],
    },
    {
      name: 'zero retained tail',
      entries: [custom(1, 'state'), message(2), message(3), compact(4), message(5)],
      expected: ['1', '3', '4', '5'],
    },
    {
      name: 'tail spanning previous compaction',
      entries: [custom(1, 'state'), message(2), compact(3, 2), message(4), compact(5, undefined, 4), message(6)],
      expected: ['1', '2', '3', '4', '5', '6'],
    },
    {
      name: 'fork suffix after compaction',
      entries: [custom(1, 'state'), message(2), compact(3, 2), { ...message(9), parentId: '3' }],
      expected: ['1', '2', '3', '9'],
    },
    {
      name: 'newest custom snapshot wins',
      entries: [custom(1, 'state'), custom(2, 'other'), custom(3, 'state'), message(4), compact(5, 4), message(6)],
      expected: ['2', '3', '4', '5', '6'],
    },
  ];
  it.each(fixtures)('matches the full context with $name', async ({ entries, expected }) => {
    const stub = stubRuntime(entries);
    const windowed = await createBridgedSessionManager(stub.runtime, '/workspace/project');
    const full = await createBridgedSessionManager(stub.runtime, '/workspace/project', undefined, entries);
    expect(windowed.buildSessionContext()).toEqual(full.buildSessionContext());
    const states = (manager: SessionManager) =>
      Object.fromEntries(
        manager
          .getBranch()
          .filter((entry) => entry.type === 'custom')
          .map((entry) => [entry.customType, entry.data]),
      );
    expect(states(windowed)).toEqual(states(full));
    expect(windowed.getBranch().map((entry) => entry.id)).toEqual(expected);
    expect(windowed.getEntries()).toHaveLength(expected.length);
    expect(stub.readEntries).not.toHaveBeenCalled();
  });

  it('restores an indexed native compaction without scanning discarded or retained pages twice', async () => {
    const stub = stubRuntime([message(1), message(2), compact(3, 2), message(4)]);
    Object.assign(stub.runtime, { latestNativeCompaction: async () => ({ marker: 3, start: 2 }) });
    const scan = vi.spyOn(stub.runtime, 'scanEntries');
    const manager = await createBridgedSessionManager(stub.runtime, '/workspace/project');
    expect(manager.getBranch().map((entry) => entry.id)).toEqual(['2', '3', '4']);
    expect(scan).not.toHaveBeenCalled();
    expect(stub.readEntriesFrom).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('streams old pages for pins but reads only the proven suffix payload', async () => {
    const entries: Entry[] = [custom(1, 'state'), ...Array.from({ length: 210 }, (_, index) => message(index + 2))];
    entries.push(compact(212, 210), message(213), message(214), compact(215, 214), message(216));
    const stub = stubRuntime(entries);
    const windowed = await createBridgedSessionManager(stub.runtime, '/workspace/project');
    expect(windowed.getBranch().map((entry) => entry.id)).toEqual(['1', '214', '215', '216']);
    expect(stub.readEntriesFrom).toHaveBeenCalledExactlyOnceWith(214);
    expect(stub.readEntries).not.toHaveBeenCalled();
  });

  it.each([false, true])('reads only the boundary suffix for a single late compaction (legacy=%s)', async (legacy) => {
    const entries: Entry[] = [custom(1, 'state'), ...Array.from({ length: 210 }, (_, index) => message(index + 2))];
    entries.push(compact(212, legacy ? undefined : 210, 2), message(213));
    const stub = stubRuntime(entries);
    const windowed = await createBridgedSessionManager(stub.runtime, '/workspace/project');
    const full = await createBridgedSessionManager(stub.runtime, '/workspace/project', undefined, entries);
    expect(windowed.buildSessionContext()).toEqual(full.buildSessionContext());
    expect(windowed.getBranch().map((entry) => entry.id)).toEqual(['1', '210', '211', '212', '213']);
    expect(stub.readEntriesFrom).toHaveBeenCalledExactlyOnceWith(210);
    expect(stub.readEntries).not.toHaveBeenCalled();
  });

  it('skips an unrepresentable legacy root compaction when resolving retained counts', async () => {
    const entries = [compact(1, undefined, 1), message(2), compact(3, undefined, 4), message(4)];
    const stub = stubRuntime(entries);
    const windowed = await createBridgedSessionManager(stub.runtime, '/workspace/project');
    const full = await createBridgedSessionManager(stub.runtime, '/workspace/project', undefined, entries);
    expect(windowed.buildSessionContext()).toEqual(full.buildSessionContext());
    expect(windowed.getBranch().map((entry) => entry.id)).toEqual(['2', '3', '4']);
    expect(stub.readEntriesFrom).toHaveBeenCalledExactlyOnceWith(2);
  });

  it.each([0, 2])(
    'starts the window at a self-headed context marker carrying %i retained messages',
    async (retained) => {
      const entries: Entry[] = [custom(1, 'state'), ...Array.from({ length: 210 }, (_, index) => message(index + 2))];
      entries.push(message(212), message(213));
      const stub = stubRuntime(entries);
      const snapshot = stub.runtime.readResumeStatistics.bind(stub.runtime);
      stub.runtime.readResumeStatistics = async () => {
        const state = await snapshot();
        return state ? { ...state, hasContextBoundary: true } : state;
      };
      const scan = stub.runtime.scanEntries;
      // The marker is a plain Po message whose stored head is itself; its model is it plus the retained tail.
      stub.runtime.scanEntries = async (...args) => {
        expect(args[1]).toBeLessThanOrEqual(32);
        const page = await scan(...args);
        return {
          ...page,
          items: page.items.map((raw) =>
            String(raw.id) === '212'
              ? { ...raw, head: raw.id, model: Array.from({ length: retained + 1 }, () => user) }
              : raw,
          ),
        };
      };
      const windowed = await createBridgedSessionManager(stub.runtime, '/workspace/project');
      const start = 212 - retained;
      expect(stub.readEntriesFrom).toHaveBeenCalledExactlyOnceWith(start);
      expect(windowed.getBranch().map((entry) => entry.id)).toEqual([
        '1',
        ...Array.from({ length: 213 - start + 1 }, (_, index) => String(start + index)),
      ]);
      expect(windowed.getBranch().some((entry) => entry.type === 'compaction')).toBe(false);
      expect(stub.readEntries).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'rebases pending or rejected locals onto newer incremental durable messages (failed=%s)',
    async (fail) => {
      let manager!: SessionManager;
      const { host, runtime, entries, readEntriesFrom } = await loadedHost(
        [],
        undefined,
        new Map([
          [
            'context',
            [
              (_event: unknown, context: { sessionManager: SessionManager }) => {
                manager = context.sessionManager;
              },
            ],
          ],
        ]),
        undefined,
        (_runtime, entries) => entries.push(message(1)),
      );
      try {
        await host.transformContext([]); // Establish the incremental watermark before the local write.
        vi.spyOn(runtime, 'appendCustomEntry').mockImplementation(() =>
          fail ? Promise.reject(new Error('write failed')) : new Promise(() => {}),
        );
        manager.appendCustomEntry('local', { pending: true });
        const localId = manager.getLeafId()!;
        manager.appendCustomEntry('second-local', { pending: true });
        const secondLocalId = manager.getLeafId()!;
        await Promise.resolve();
        entries.push(message(2));
        readEntriesFrom.mockClear();
        await host.transformContext([]);
        expect(readEntriesFrom).toHaveBeenCalledExactlyOnceWith(1);
        expect(manager.getBranch().map((entry) => entry.id)).toEqual(['1', '2', localId, secondLocalId]);
        expect(manager.buildSessionContext().messages).toEqual([user, user]);
        expect(manager.getEntry(localId)).toMatchObject({
          parentId: '2',
          customType: 'local',
          data: { pending: true },
        });
        expect(manager.getEntry(secondLocalId)).toMatchObject({ parentId: localId, customType: 'second-local' });
      } finally {
        await host.shutdown();
      }
    },
  );

  it('opens a single manager only when an extension requests the staged branch', async () => {
    const create = vi.spyOn(SessionManager, 'inMemory');
    let read!: () => SessionManager;
    const start = (_event: unknown, context: { sessionManager: SessionManager }) => {
      read = () => context.sessionManager;
    };
    const { host, entries, emit } = await loadedHost([], undefined, new Map([['session_start', [start]]]));
    try {
      entries.push(message(1));
      await host.transformContext([]);
      await emit({ type: 'entry_appended', entry: message(2) });
      expect(create).not.toHaveBeenCalled();
      const manager = read();
      expect(manager.getBranch().map((entry) => entry.id)).toEqual(['1', '2']);
      expect(read()).toBe(manager);
      expect(create).toHaveBeenCalledOnce();
    } finally {
      create.mockRestore();
      await host.shutdown();
    }
  });
  it('skips Pi context cloning without handlers but still backfills', async () => {
    let manager!: SessionManager;
    const { host, entries, readEntries } = await loadedHost(
      [],
      undefined,
      new Map([
        [
          'session_start',
          [
            (_event: unknown, context: { sessionManager: SessionManager }) => {
              manager = context.sessionManager;
            },
          ],
        ],
      ]),
    );
    const clone = vi.spyOn(ExtensionRunner.prototype, 'emitContext');
    try {
      entries.push(message(1));
      const input: AgentMessage[] = [
        {
          role: 'custom',
          customType: 'native',
          content: 'input',
          display: false,
          details: { callback: () => undefined },
          timestamp: CREATED_AT,
        },
      ];
      expect(await host.transformContext(input)).toBe(input);
      expect(clone).not.toHaveBeenCalled();
      expect(manager.getEntry('1')).toBeDefined();
      expect(readEntries).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
      await host.shutdown();
    }
  });

  it.each([false, true])('keeps pending or failed local writes across live compaction (failed=%s)', async (fail) => {
    let manager!: SessionManager;
    const { host, runtime, entries, emit } = await loadedHost(
      [],
      undefined,
      new Map([
        [
          'context',
          [
            (_event: unknown, context: { sessionManager: SessionManager }) => {
              manager = context.sessionManager;
            },
          ],
        ],
      ]),
    );
    try {
      entries.push(custom(1, 'state'), message(2));
      await host.transformContext([]);
      const write = vi
        .spyOn(runtime, 'appendCustomEntry')
        .mockImplementation(() => (fail ? Promise.reject(new Error('write failed')) : new Promise(() => {})));
      manager.appendCustomEntry('local', { pending: true });
      const localId = manager.getLeafId()!;
      await Promise.resolve();
      const entry = compact(3, 2);
      await emit({ type: 'entry_appended', entry });
      expect(manager.getEntry(localId)).toMatchObject({ type: 'custom', customType: 'local' });
      await host.transformContext([]);
      expect(manager.getEntry(localId)).toBeDefined();
      expect(manager.getBranch().at(-1)?.id).toBe(localId);
      write.mockRestore();
    } finally {
      await host.shutdown();
    }
  });

  it('keeps a delayed acknowledgement and concurrent append during a cold sweep', async () => {
    let manager!: SessionManager;
    const { host, runtime, entries, emit, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map([
        [
          'context',
          [
            (_event: unknown, context: { sessionManager: SessionManager }) => {
              manager = context.sessionManager;
            },
          ],
        ],
      ]),
    );
    try {
      entries.push(message(1));
      await host.transformContext([]); // Empty starting branch leaves the cold-sweep watermark unset.
      vi.spyOn(runtime, 'appendCustomEntry').mockImplementation(() => new Promise(() => {}));
      manager.appendCustomEntry('local', { pending: true });
      const localId = manager.getLeafId()!;
      const snapshot = [...entries];
      let finish!: (raw: { entries: Entry[]; leafId: string | null }) => void;
      readEntriesFrom.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const sweep = host.transformContext([]);
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      await emit({ type: 'entry_appended', entry: { ...custom(2, 'local'), data: { pending: true } } });
      await emit({ type: 'entry_appended', entry: message(3) });
      finish({ entries: snapshot, leafId: '1' });
      await sweep;
      expect(manager.getEntry(localId)).toMatchObject({ type: 'custom', customType: 'local' });
      expect(manager.getBranch().map((entry) => entry.id)).toEqual(['1', localId, '3']);
      // The acknowledgement still resolves the original Pi ID when the durable suffix catches up.
      await host.transformContext([]);
      expect(manager.getEntries().filter((entry) => entry.type === 'custom')).toHaveLength(1);
      expect(manager.getEntry('2')).toBeUndefined();
    } finally {
      await host.shutdown();
    }
  });

  it.each([2, 3])(
    'refreshes a pruned or pre-compaction retained navigation tip (%s) before session_tree',
    async (tip) => {
      let manager!: SessionManager;
      const seen: string[][] = [];
      const contexts: ReturnType<SessionManager['buildSessionContext']>[] = [];
      const { host, runtime, entries, emit, readEntries } = await loadedHost(
        [],
        undefined,
        new Map([
          [
            'session_start',
            [
              (_event: unknown, context: { sessionManager: SessionManager }) => {
                manager = context.sessionManager;
              },
            ],
          ],
          [
            'session_tree',
            [
              () => {
                seen.push(manager.getBranch().map((entry) => entry.id));
                contexts.push(manager.buildSessionContext());
              },
            ],
          ],
        ]),
        undefined,
        (_runtime, entries) => entries.push(custom(1, 'state'), message(2), message(3), compact(4, 3), message(5)),
      );
      try {
        expect(manager.getEntry('2')).toBeUndefined();
        await emit({ type: 'navigation_start' });
        entries.splice(tip); // Stub fork-aware scan now exposes the selected older branch.
        const full = await createBridgedSessionManager(runtime, '/workspace/project', undefined, entries);
        await emit({ type: 'navigation_end', status: 'completed', tipId: String(tip), fromTipId: '5' });
        expect(seen).toEqual([entries.map((entry) => entry.id)]);
        expect(contexts).toEqual([full.buildSessionContext()]);
        expect(readEntries).not.toHaveBeenCalled();
      } finally {
        await host.shutdown();
      }
    },
  );

  it.each(['context', 'session_compact'])(
    'widens a live legacy retained tail beyond the prior cut before %s handlers',
    async (eventName) => {
      let manager!: SessionManager;
      const observed: ReturnType<SessionManager['buildSessionContext']>[] = [];
      const { host, runtime, entries, emit, readEntries, readEntriesFrom } = await loadedHost(
        [],
        undefined,
        new Map([
          [
            'session_start',
            [
              (_event: unknown, context: { sessionManager: SessionManager }) => {
                manager = context.sessionManager;
              },
            ],
          ],
          [
            eventName,
            [
              () => {
                observed.push(manager.buildSessionContext());
              },
            ],
          ],
        ]),
        undefined,
        (_runtime, entries) => entries.push(message(1), message(2), compact(3, 2)),
      );
      try {
        expect(manager.getEntry('1')).toBeUndefined();
        await host.transformContext([]);
        await emit({ type: 'entry_appended', entry: message(4) });
        await emit({ type: 'entry_appended', entry: compact(5, undefined, 4) });
        const full = await createBridgedSessionManager(runtime, '/workspace/project', undefined, entries);
        if (eventName === 'context') await host.transformContext([]);
        else await emit({ type: 'compaction_end', status: 'completed', reason: 'manual', entryId: '5' });
        expect(observed.at(-1)).toEqual(full.buildSessionContext());
        expect(manager.getEntry('1')).toBeDefined();
        expect(manager.buildSessionContext()).toEqual(full.buildSessionContext());
        await host.transformContext([]);
        await host.transformContext([]);
        expect(readEntriesFrom).toHaveBeenLastCalledWith(5);
        expect(readEntries).not.toHaveBeenCalled();
      } finally {
        await host.shutdown();
      }
    },
  );

  it('fences a late navigation window before replacing or emitting session_tree', async () => {
    let manager!: SessionManager;
    const tree = vi.fn();
    const { host, entries, emit, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map([
        [
          'session_start',
          [
            (_event: unknown, context: { sessionManager: SessionManager }) => {
              manager = context.sessionManager;
            },
          ],
        ],
        ['session_tree', [tree]],
      ]),
      undefined,
      (_runtime, entries) => entries.push(message(1), message(2), compact(3, 2)),
    );
    try {
      await emit({ type: 'navigation_start' });
      entries.splice(1);
      let finish!: (raw: { entries: Entry[]; leafId: string | null }) => void;
      readEntriesFrom.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const navigation = emit({ type: 'navigation_end', status: 'completed', tipId: '1', fromTipId: '3' });
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      await emit({ type: 'navigation_start' });
      finish({ entries: [...entries], leafId: '1' });
      await navigation;
      expect(tree).not.toHaveBeenCalled();
      expect(manager.getEntry('1')).toBeUndefined();
      await emit({ type: 'navigation_end', status: 'completed', tipId: '1', fromTipId: '3' });
      expect(tree).toHaveBeenCalledOnce();
      expect(manager.getBranch().map((entry) => entry.id)).toEqual(['1']);
    } finally {
      await host.shutdown();
    }
  });

  it('reports Pi history size through appends and compaction, and zero at shutdown', async () => {
    const sizes: number[] = [];
    const { host, emit } = await loadedHost([], undefined, new Map(), undefined, undefined, (bytes) =>
      sizes.push(bytes),
    );
    for (let id = 1; id <= 6; id++) await emit({ type: 'entry_appended', entry: message(id) });
    const grown = sizes.slice(-6);
    expect(grown).toEqual([...grown].sort((a, b) => a - b));
    expect(grown[0]).toBeLessThan(grown[5]!);
    await emit({ type: 'entry_appended', entry: compact(7, 6) });
    // The window keeps message 6 and the compaction, so the estimate falls below six messages.
    expect(sizes.at(-1)).toBeLessThan(grown[5]!);
    await host.shutdown();
    expect(sizes.at(-1)).toBe(0);
  });
  it('recycles live mirrors repeatedly while keeping the manager and newest state', async () => {
    let manager!: SessionManager;
    const identities: SessionManager[] = [];
    const { host, entries, emit, runtime } = await loadedHost(
      [],
      undefined,
      new Map([
        [
          'context',
          [
            (_event: unknown, context: { sessionManager: SessionManager }) => {
              manager = context.sessionManager;
              identities.push(manager);
            },
          ],
        ],
      ]),
    );
    try {
      entries.push(custom(1, 'state'));
      await host.transformContext([]);
      for (let epoch = 0; epoch < 4; epoch++) {
        const base = 2 + epoch * 4;
        const next = [custom(base, 'state'), message(base + 1), compact(base + 2, base + 1), message(base + 3)];
        for (const entry of next) await emit({ type: 'entry_appended', entry });
        await host.transformContext([]);
        const full = await createBridgedSessionManager(runtime, '/workspace/project', undefined, entries);
        expect(manager.buildSessionContext()).toEqual(full.buildSessionContext());
        expect(manager.getEntries()).toHaveLength(4);
        expect(manager.getBranch()[0]).toMatchObject({ id: String(base), type: 'custom' });
      }
      expect(new Set(identities).size).toBe(1);
    } finally {
      await host.shutdown();
    }
  });
});

describe('Pi SessionManager contract', () => {
  // The bridge intercepts _persist, which is public in Pi's shipped types but is not a documented
  // extension point. If a Pi release renames it, this fails here instead of silently dropping
  // every extension-authored session write.
  it('still exposes _persist as the single append persistence hook', () => {
    const manager = SessionManager.inMemory('/workspace/project');
    expect(typeof manager._persist).toBe('function');
  });

  it('still supports in-place fileEntries/_buildIndex rewrites without replacing the manager', () => {
    const manager = SessionManager.inMemory('/workspace/project');
    manager.appendCustomEntry('old', {});
    const internal = manager as unknown as { fileEntries: unknown[]; _buildIndex(): void };
    expect(Array.isArray(internal.fileEntries)).toBe(true);
    expect(typeof internal._buildIndex).toBe('function');
    internal.fileEntries = [manager.getHeader()];
    internal._buildIndex();
    expect(manager.getEntries()).toEqual([]);
    expect(manager.getBranch()).toEqual([]);
    expect(manager.getLeafId()).toBeNull();
  });

  it('routes every append through _persist', () => {
    const manager = SessionManager.inMemory('/workspace/project');
    const seen: SessionEntry[] = [];
    manager._persist = (entry) => {
      seen.push(entry);
    };

    manager.appendCustomEntry('probe', {});
    manager.appendMessage({ role: 'user', content: 'hello', timestamp: CREATED_AT });

    expect(seen.map((entry) => entry.type)).toEqual(['custom', 'message']);
  });
});

describe('Pi extension UI theme access', () => {
  // The headless UI context needs Pi's Theme, whose singleton module is not in the package
  // exports map. A fresh runner's no-op UI context is the only supported route to it.
  it('exposes a theme through the runner rather than a blocked deep import', () => {
    const manager = SessionManager.inMemory('/workspace/project');
    const runner = new ExtensionRunner(
      [],
      { flagValues: new Map() } as unknown as ConstructorParameters<typeof ExtensionRunner>[1],
      '/workspace/project',
      manager,
      new ModelRegistry({} as unknown as ConstructorParameters<typeof ModelRegistry>[0]),
    );

    expect(runner.hasUI()).toBe(false);
    initTheme(undefined, false);
    expect(resolveDefaultTheme(runner).constructor.name).toBe('Theme');
  });

  it('routes dialogs and presentation updates to the current headless client', async () => {
    const request = vi.fn<() => Promise<unknown>>();
    const notify = vi.fn();
    const setStatus = vi.fn();
    const appendComposerText = vi.fn();
    const client = { request, notify, setStatus, appendComposerText };
    let connected = true;
    const ui = createHeadlessUiContext(() => (connected ? client : undefined), undefined as never);
    const { signal } = new AbortController();
    request
      .mockResolvedValueOnce('B')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce('answer')
      .mockResolvedValueOnce('edited');
    expect(await ui.select('Pick', ['A', 'B'], { signal })).toBe('B');
    expect(await ui.confirm('Confirm', 'Proceed?', { signal })).toBe(true);
    expect(await ui.input('Input', 'hint', { signal })).toBe('answer');
    expect(await ui.editor('Edit', 'draft')).toBe('edited');
    expect(request.mock.calls).toEqual([
      [
        {
          kind: 'select',
          title: 'Pick',
          options: [
            { label: 'A', value: 'A' },
            { label: 'B', value: 'B' },
          ],
        },
        signal,
      ],
      [{ kind: 'confirm', title: 'Confirm', message: 'Proceed?' }, signal],
      [{ kind: 'input', title: 'Input' }, signal],
      [{ kind: 'input', title: 'Edit', multiline: true, initialValue: 'draft' }, undefined],
    ]);
    ui.notify('');
    ui.notify('Ready');
    ui.notify('Retry', 'warning');
    ui.setStatus('bridge', 'Working');
    ui.setStatus('bridge', undefined);
    ui.pasteToEditor('insert me');
    expect(notify.mock.calls).toEqual([[{ body: 'Ready' }], [{ body: 'Retry', level: 'warning' }]]);
    expect(setStatus.mock.calls).toEqual([
      ['bridge', 'Working'],
      ['bridge', undefined],
    ]);
    expect(appendComposerText).toHaveBeenCalledExactlyOnceWith('insert me');
    connected = false;
    request.mockClear();
    expect(await ui.select('Pick', ['A'])).toBeUndefined();
    expect(await ui.confirm('Confirm', 'Proceed?')).toBe(false);
    expect(await ui.input('Input')).toBeUndefined();
    expect(await ui.editor('Edit')).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it('offers safe defaults for terminal-only UI capabilities', async () => {
    const ui = createHeadlessUiContext(() => undefined, undefined as never);
    ui.onTerminalInput(() => undefined)();
    ui.setWorkingMessage('busy');
    ui.setWorkingVisible(false);
    ui.setWorkingIndicator();
    ui.setHiddenThinkingLabel('thinking');
    ui.setWidget('widget', ['text']);
    ui.setFooter(undefined);
    ui.setHeader(undefined);
    ui.setTitle('title');
    await expect(
      ui.custom(() => {
        throw new Error('Cannot construct a terminal component without a TUI');
      }),
    ).resolves.toBeUndefined();
    ui.setEditorText('ignored');
    ui.addAutocompleteProvider((provider) => provider);
    ui.setEditorComponent(undefined);
    ui.setToolsExpanded(true);
    expect(ui.getEditorText()).toBe('');
    expect(ui.getEditorComponent()).toBeUndefined();
    expect(ui.getToolsExpanded()).toBe(false);
    expect(ui.getAllThemes()).toEqual([]);
    expect(ui.getTheme('dark')).toBeUndefined();
    expect(ui.setTheme('dark')).toMatchObject({ success: false });
  });
});

describe('Pi headless adapter contracts', () => {
  function hostState() {
    const runtime = Object.assign(stubRuntime([]).runtime, {
      setName: vi.fn(async () => {}),
      setLabel: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      setThinkingLevel: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      compact: vi.fn(async () => {}),
      stop: vi.fn(),
    });
    const model = { provider: 'fixture', id: 'model', contextWindow: 1000 } as Model<Api>;
    const notice = vi.fn();
    const settings = SettingsManager.inMemory();
    const options: Parameters<typeof createPiExtensionHost>[0] = {
      files,
      runtime,
      settings,
      getModel: () => model,
      getThinkingLevel: () => 'off',
      onNotice: notice,
      models: { getModel: vi.fn(() => model) } as unknown as ConstructorParameters<typeof ModelRegistry>[0],
      cwd: '/workspace/project',
      agentDir: '/workspace/project/.pi',
      client: () => undefined,
      preload: undefined,
    };
    return {
      runtime,
      model,
      notice,
      settings,
      options,
      state: createPiExtensionHostState(options, asyncContext, Effect.runPromiseExit),
    };
  }

  it('forwards Pi session actions, reports write failures and fences revoked hooks', async () => {
    const { state, runtime, model, notice, settings } = hostState();
    const { actions, contextActions } = createHostActions(state);
    const { setName, setLabel, setModel, setThinkingLevel, abort, compact, stop } = runtime;
    const error = new Error('write denied');
    setName.mockRejectedValueOnce(error);
    setLabel.mockRejectedValueOnce(error);
    setThinkingLevel.mockRejectedValueOnce(error);
    abort.mockRejectedValueOnce(error);
    compact.mockRejectedValueOnce(error);
    vi.spyOn(runtime, 'appendCustomEntry').mockRejectedValueOnce(error);
    vi.spyOn(runtime, 'appendMessage').mockRejectedValueOnce(error);
    vi.spyOn(runtime, 'submitInternalMessage').mockImplementationOnce(
      async () => ({ settled: Promise.reject(error) }) as never,
    );
    actions.setSessionName('name');
    actions.setLabel('entry', 'label');
    actions.setThinkingLevel('high');
    actions.appendEntry('fixture', {});
    actions.sendMessage({ customType: 'fixture', content: [], display: false, details: { diagnostic: true } });
    actions.sendUserMessage('hello');
    contextActions.abort();
    contextActions.compact();
    contextActions.shutdown();
    expect(await actions.setModel(model)).toBe(true);
    expect(setModel).toHaveBeenCalledExactlyOnceWith({ provider: model.provider, id: model.id });
    expect(setName).toHaveBeenCalledExactlyOnceWith('name');
    expect(setLabel).toHaveBeenCalledExactlyOnceWith('entry', 'label');
    expect(setThinkingLevel).toHaveBeenCalledExactlyOnceWith('high');
    expect(stop).toHaveBeenCalledOnce();
    expect(actions.getSettings()).toEqual(settings.getSettings());
    expect(actions.getSessionName()).toBeUndefined();
    expect(actions.getCommands()).toEqual([]);
    expect(actions.getThinkingLevel()).toBe('off');
    expect(contextActions.getModel()).toBe(model);
    expect(contextActions.getScopedModels()).toEqual([]);
    expect(contextActions.getSystemPrompt()).toBe('');
    expect(contextActions.getSignal()).toBeUndefined();
    expect(contextActions.isProjectTrusted()).toBe(true);
    expect(contextActions.isIdle()).toBe(true);
    state.currentOperation = 'compaction';
    expect(contextActions.isIdle()).toBe(false);
    await expect.poll(() => notice.mock.calls.length).toBe(8);
    for (const action of [
      'abort',
      'append_entry',
      'compact',
      'send_message',
      'send_user_message',
      'set_label',
      'set_session_name',
      'set_thinking_level',
    ]) {
      expect(notice).toHaveBeenCalledWith(`Pi extension ${action}: ${error.message}`);
    }
    await state.mutationFence.run({ revoked: () => true }, async () => {
      actions.setSessionName('ignored');
      actions.setLabel('entry', 'ignored');
      actions.setThinkingLevel('low');
      actions.appendEntry('ignored', {});
      actions.sendMessage({ customType: 'ignored', content: [], display: false });
      actions.sendUserMessage('ignored');
      actions.setActiveTools([]);
      actions.refreshTools();
      expect(await actions.setModel(model)).toBe(false);
    });
    for (const call of [
      setName,
      setLabel,
      setModel,
      setThinkingLevel,
      runtime.appendMessage,
      runtime.appendCustomEntry,
      runtime.submitInternalMessage,
    ])
      expect(call).toHaveBeenCalledOnce();
  });

  it('projects cold compactions and handles events before the runner is loaded', async () => {
    const { state, runtime, notice } = hostState();
    const { piCompactionEntry, turnBoundaryContext, onHarnessEvent } = createHostEvents(state);
    const entry = {
      type: 'compaction',
      id: '2',
      seq: 2,
      parentId: '1',
      timestamp: CREATED_AT,
      summary: 'summary',
      tokensBefore: 100,
      retainedTail: [],
      firstKeptEntryId: '1',
      fromHook: false,
    } as const;
    const scan = vi.spyOn(runtime, 'scanEntries').mockResolvedValueOnce({ items: [entry] } as never);
    expect(await piCompactionEntry('2')).toMatchObject({ id: '2', summary: 'summary' });
    expect(scan).toHaveBeenCalledOnce();
    const history = vi
      .spyOn(runtime, 'readEntriesFrom')
      .mockResolvedValueOnce({ entries: [{ ...entry, id: 'legacy' }] } as never);
    expect(await piCompactionEntry('legacy')).toMatchObject({ id: 'legacy', summary: 'summary' });
    expect(history).toHaveBeenCalledOnce();
    expect(await piCompactionEntry('3')).toBeUndefined();
    expect(turnBoundaryContext()).toMatchObject({ contextEntries: [], contextMessages: [], canContinue: true });
    await onHarnessEvent({
      type: 'navigation_end',
      lane: 'main',
      runId: 'nav',
      fromTipId: '2',
      tipId: null,
      endedAt: CREATED_AT,
      status: 'completed',
    });
    await onHarnessEvent({
      type: 'config_update',
      property: 'model',
      value: { provider: 'fixture', modelId: 'model' },
    } as HarnessEvent);
    await onHarnessEvent({ type: 'value_update', value: 'session_name', name: 'not loaded' });
    expect(notice).not.toHaveBeenCalled();
    vi.spyOn(runtime, 'readState').mockRejectedValueOnce(new Error('read failed'));
    await onHarnessEvent({ type: 'run_end', lane: 'main', runId: 'run', endedAt: CREATED_AT });
    expect(notice).toHaveBeenCalledWith("Pi extension event 'run_end': read failed");
  });

  it('keeps readable discovered skills when another skill body cannot be read', async () => {
    const cwd = temporaryRoot();
    const paths = ['ordinary', 'manual', 'unreadable'].map((name) => {
      const file = path.join(cwd, `${name}.md`);
      writeFileSync(
        file,
        `---\nname: ${name}\ndescription: Fixture skill\n${name === 'manual' ? 'disable-model-invocation: true\n' : ''}---\nBody of ${name}\n`,
      );
      return { path: file };
    });
    const runner = { emitResourcesDiscover: vi.fn(async () => ({ skillPaths: paths })) } as unknown as ExtensionRunner;
    const unavailable = paths[2]!.path;
    const readTextFile = vi.fn<typeof files.readTextFile>((file, context) =>
      file === unavailable
        ? Promise.resolve({ ok: false, error: { message: 'read denied' } } as never)
        : files.readTextFile(file, context),
    );
    const notice = vi.fn();
    const skills = await loadPiSkills(runner, cwd, cwd, notice, { readTextFile });
    expect(skills).toHaveLength(2);
    expect(skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'ordinary', content: expect.stringContaining('Body of ordinary') }),
        expect.objectContaining({ name: 'manual', disableModelInvocation: true }),
      ]),
    );
    expect(notice).toHaveBeenCalledWith(`Pi skill ${unavailable}: read denied`);
  });

  it('reconstructs the retained compaction tail and preserves optional result metadata', () => {
    const user = { role: 'user', content: 'keep this', timestamp: CREATED_AT } as const;
    const branch: SessionEntry[] = [
      { type: 'message', id: 'keep', parentId: null, timestamp: new Date(CREATED_AT).toISOString(), message: user },
    ];
    const usage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    expect(
      toHarnessCompactResult(
        { firstKeptEntryId: 'keep', summary: 'summary', tokensBefore: 50, usage, details: { fixture: true } },
        branch,
      ),
    ).toEqual({ summary: 'summary', tokensBefore: 50, retainedTail: [user], usage, details: { fixture: true } });
    expect(
      toHarnessCompactResult({ firstKeptEntryId: 'missing', summary: 'summary', tokensBefore: 50 }, branch),
    ).toEqual({ summary: 'summary', tokensBefore: 50, retainedTail: [] });
  });

  it('prepares direct Pi tool arguments, reports progress and maps harness failures', async () => {
    const { options } = hostState();
    const extension = stubExtension(['test']);
    const tool = extension.tools.get('test')!;
    const text = { type: 'text', text: 'partial' } as const;
    const prepareArguments = vi.fn(() => ({ prepared: true }));
    const execute = vi.fn<RegisteredTool['definition']['execute']>(async (_id, _args, _signal, update) => {
      update?.({ content: [text], details: {} });
      return { content: [text], details: {} };
    });
    extension.tools.set('test', {
      ...tool,
      definition: {
        ...tool.definition,
        prepareArguments,
        execute,
        executionMode: 'sequential',
        label: 'Test tool',
        promptSnippet: 'fixture snippet',
      },
    });
    const host = createPiExtensionHost(
      {
        ...options,
        preload: { extensions: [extension], errors: [], runtime: createExtensionRuntime() },
      },
      asyncContext,
    );
    await host.load();
    try {
      const update = vi.fn();
      await expect(host.executeTool('test', 'call', {}, undefined, update)).resolves.toMatchObject({ content: [text] });
      expect(prepareArguments).toHaveBeenCalledExactlyOnceWith({});
      expect(execute.mock.calls[0]?.[1]).toEqual({ prepared: true });
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ content: [text] }));
      expect(() => host.executeTool('unknown', 'call', {}, undefined, undefined)).toThrow('Unknown Pi extension tool');
      expect(host.toolGuidance).toEqual([expect.objectContaining({ promptSnippet: 'fixture snippet' })]);
      const harnessTool = host.tools[0]!;
      expect(harnessTool).toMatchObject({ executionMode: 'sequential', label: 'Test tool' });
      const invoke = () =>
        harnessTool.execute(
          'call',
          { prepared: true },
          update,
          undefined as never,
          undefined as never,
          BACKGROUND_CONTEXT,
        );
      execute.mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: 'tool error' }], details: {} });
      await expect(invoke()).rejects.toThrow('tool error');
      execute.mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }],
        details: {},
      });
      await expect(invoke()).rejects.toThrow("Tool 'test' failed");
      expect(prepareArguments).toHaveBeenCalledOnce();
    } finally {
      await host.shutdown();
    }
  });
});

function stubExtension(names: readonly string[], handlers: Map<string, unknown> = new Map()): Extension {
  const tools = new Map<string, RegisteredTool>();
  for (const name of names) {
    tools.set(name, {
      definition: {
        name,
        description: `${name} tool`,
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        promptGuidelines: [`Use ${name} only when it applies.`],
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      },
      sourceInfo: { extensionPath: `/extensions/${name}.mjs` },
    } as unknown as RegisteredTool);
  }
  return {
    path: '/extensions/stub.mjs',
    tools,
    handlers,
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
    messageRenderers: new Map(),
  } as unknown as Extension;
}

it('releases the event subscription when startup fails before lifecycle subscription', async () => {
  const unsubscribe = vi.fn();
  const failure = new Error('lifecycle unavailable');
  await expect(
    loadedHost([], undefined, undefined, undefined, (runtime) => {
      vi.spyOn(runtime, 'onEvent').mockReturnValue(unsubscribe);
      vi.spyOn(runtime, 'readLifecycle').mockRejectedValue(failure);
    }),
  ).rejects.toBe(failure);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it('removes both session listeners once across concurrent shutdown calls', async () => {
  const stopEvents = vi.fn();
  const stopFrames = vi.fn();
  const { host } = await loadedHost([], undefined, undefined, undefined, (runtime) => {
    vi.spyOn(runtime, 'onEvent').mockReturnValue(stopEvents);
    vi.spyOn(runtime, 'onPresentationFrame').mockReturnValue(stopFrames);
  });
  await Promise.all([host.shutdown(), host.shutdown()]);
  expect(stopEvents).toHaveBeenCalledTimes(1);
  expect(stopFrames).toHaveBeenCalledTimes(1);
});

it('interrupts an unfinished lifecycle read when the owning plugin generation closes', async () => {
  const owner = Scope.makeUnsafe();
  const stopEvents = vi.fn();
  const subscribeFrames = vi.fn(() => () => undefined);
  let reading!: () => void;
  const pending = new Promise<void>((resolve) => {
    reading = resolve;
  });
  const loading = loadedHost(
    [],
    undefined,
    undefined,
    undefined,
    (runtime) => {
      vi.spyOn(runtime, 'onEvent').mockReturnValue(stopEvents);
      vi.spyOn(runtime, 'onPresentationFrame').mockImplementation(subscribeFrames);
      vi.spyOn(runtime, 'readLifecycle').mockImplementation(() => {
        reading();
        return new Promise<never>(() => {});
      });
    },
    undefined,
    undefined,
    owner,
  );
  const interrupted = expect(loading).rejects.toBeDefined();
  await pending;
  await Effect.runPromise(Scope.close(owner, Exit.void));
  await interrupted;
  expect(stopEvents).toHaveBeenCalledTimes(1);
  expect(subscribeFrames).not.toHaveBeenCalled();
});

async function loadedHost(
  names: readonly string[],
  onActiveToolsChanged?: () => void,
  handlers: Map<string, unknown> = new Map(),
  onNotice?: (message: string) => void,
  prepare?: (runtime: DirectHarnessRuntime, entries: Entry[]) => void,
  onHistorySize?: (bytes: number) => void,
  getModel: () => Model<Api> | undefined = () => undefined,
  owner?: Scope.Scope,
) {
  const entries: Entry[] = [];
  const stub = stubRuntime(entries);
  prepare?.(stub.runtime, entries);
  const preload: LoadExtensionsResult = {
    extensions: [stubExtension(names, handlers)],
    errors: [],
    runtime: createExtensionRuntime(),
  };
  initTheme(undefined, false);
  const host = createPiExtensionHost(
    {
      files,
      cwd: '/workspace/project',
      agentDir: '/workspace/project/.pi',
      models: {} as unknown as ConstructorParameters<typeof ModelRegistry>[0],
      settings: SettingsManager.inMemory(),
      runtime: stub.runtime,
      preload,
      getModel,
      getThinkingLevel: () => 'off',
      client: () => undefined,
      onNotice,
      ...(onActiveToolsChanged === undefined ? {} : { onActiveToolsChanged }),
      ...(onHistorySize === undefined ? {} : { onHistorySize }),
    },
    asyncContext,
    owner ? { owner, runExit: Effect.runPromiseExit, runCleanup: Effect.runPromise } : undefined,
  );
  await host.load();
  // bindCore copies the host's actions onto the shared runtime, which is the object every
  // extension's ExtensionAPI calls through. Reaching it here exercises the real seam.
  return {
    host,
    actions: preload.runtime,
    runtime: stub.runtime,
    emit: stub.emit,
    readEntries: stub.readEntries,
    readEntriesFrom: stub.readEntriesFrom,
    entries,
    appended: stub.appended,
  };
}

describe('Pi extension tool surface in the headless host', () => {
  it.each([
    ['toolUse', 0, 120_000, 120_000, 60],
    ['stop', 300_000, 130_000, 130_000, 65],
    ['stop', 0, 0, null, null],
    ['stop', -1, -1, null, null],
  ] as const)(
    'reports consistent live and resumed bridge context for %s (%s, %s)',
    async (stopReason, input, totalTokens, tokens, percent) => {
      const provider = 'antigravity-bridge';
      const message: Extract<AgentMessage, { role: 'assistant' }> = {
        role: 'assistant',
        api: provider,
        provider,
        model: 'default',
        content: [],
        stopReason,
        timestamp: CREATED_AT,
        usage: {
          input,
          totalTokens,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const getModel = () => ({ contextWindow: 200_000 }) as Model<Api>;
      const entry = messageEntry('1', message);
      const readContext = (_event: unknown, ctx: { getContextUsage(): unknown }) => ctx.getContextUsage();
      const live = vi.fn(readContext);
      const resumed = vi.fn(readContext);
      const first = await loadedHost(
        [],
        undefined,
        new Map([['message_end', [live]]]),
        undefined,
        undefined,
        undefined,
        getModel,
      );
      try {
        await first.emit({ type: 'message_end', lane: 'main', message, entryId: entry.id });
        expect(live.mock.results[0]?.value).toEqual({ tokens, percent, contextWindow: 200_000 });
      } finally {
        await first.host.shutdown();
      }
      const second = await loadedHost(
        [],
        undefined,
        new Map([['session_start', [resumed]]]),
        undefined,
        (_runtime, entries) => entries.push(entry),
        undefined,
        getModel,
      );
      try {
        expect(resumed.mock.results[0]?.value).toEqual(live.mock.results[0]?.value);
      } finally {
        await second.host.shutdown();
      }
    },
  );
  it('tracks hidden retained pending work and fences late snapshot reads', async () => {
    const pending = vi.fn();
    let publish!: Parameters<DirectHarnessRuntime['onPresentationFrame']>[0];
    let finishOld!: (state: Record<string, unknown>) => void;
    const old = new Promise<Record<string, unknown>>((resolve) => {
      finishOld = resolve;
    });
    let finishShutdown!: (state: Record<string, unknown>) => void;
    const shutdownRead = new Promise<Record<string, unknown>>((resolve) => {
      finishShutdown = resolve;
    });
    const { host } = await loadedHost(
      [],
      undefined,
      new Map([
        [
          'session_start',
          [
            (_event: unknown, context: { hasPendingMessages(): boolean }) => {
              pending.mockImplementation(() => context.hasPendingMessages());
            },
          ],
        ],
      ]),
      undefined,
      (runtime) => {
        runtime.readState = vi
          .fn()
          .mockResolvedValueOnce({ pendingMessageCount: 2 })
          .mockReturnValueOnce(old)
          .mockResolvedValueOnce({ pendingMessageCount: 0 })
          .mockReturnValueOnce(shutdownRead);
        runtime.onPresentationFrame = (listener) => {
          publish = listener;
          return () => undefined;
        };
      },
    );
    try {
      expect(pending()).toBe(true);
      const frame = { type: 'lifecycle_update', lifecycle: { revision: 1, operation: null, paused: true, queue: [] } };
      publish(frame);
      publish(frame);
      await vi.waitFor(() => expect(pending()).toBe(false));
      finishOld({ pendingMessageCount: 3 });
      await Promise.resolve();
      expect(pending()).toBe(false);
      publish(frame);
      await host.shutdown();
      finishShutdown({ pendingMessageCount: 4 });
      await Promise.resolve();
      expect(pending()).toBe(false);
    } finally {
      await host.shutdown();
    }
  });
  it('awaits fresh pending state before settlement and ignores an older lifecycle snapshot', async () => {
    const pending = vi.fn();
    const ends = vi.fn((_event: unknown, context: { hasPendingMessages(): boolean }) => {
      expect(context.hasPendingMessages()).toBe(false);
    });
    const settled = vi.fn((_event: unknown, context: { hasPendingMessages(): boolean }) => {
      expect(context.hasPendingMessages()).toBe(false);
    });
    let publish!: Parameters<DirectHarnessRuntime['onPresentationFrame']>[0];
    let finishOld!: (state: Record<string, unknown>) => void;
    const old = new Promise<Record<string, unknown>>((resolve) => {
      finishOld = resolve;
    });
    let finishFresh!: (state: Record<string, unknown>) => void;
    const fresh = new Promise<Record<string, unknown>>((resolve) => {
      finishFresh = resolve;
    });
    const readState = vi
      .fn()
      .mockResolvedValueOnce({ pendingMessageCount: 1 })
      .mockReturnValueOnce(old)
      .mockReturnValueOnce(fresh)
      .mockReturnValueOnce(old);
    const { host, emit } = await loadedHost(
      [],
      undefined,
      new Map<string, unknown>([
        [
          'session_start',
          [
            (_event: unknown, context: { hasPendingMessages(): boolean }) => {
              pending.mockImplementation(() => context.hasPendingMessages());
            },
          ],
        ],
        ['agent_end', [ends]],
        ['agent_settled', [settled]],
      ]),
      undefined,
      (runtime) => {
        runtime.readState = readState;
        runtime.onPresentationFrame = (listener) => {
          publish = listener;
          return () => undefined;
        };
      },
    );
    try {
      await emit({ type: 'run_start', lane: 'main', runId: 'run', startedAt: CREATED_AT });
      publish({ type: 'lifecycle_update', lifecycle: { revision: 1, operation: null, paused: true, queue: [] } });
      const ending = emit({
        type: 'run_end',
        lane: 'main',
        runId: 'run',
        fromTipId: null,
        tipId: null,
        endedAt: CREATED_AT,
        status: 'completed',
      });
      await vi.waitFor(() => expect(readState).toHaveBeenCalledTimes(3));
      // A lifecycle refresh started during settlement must not invalidate its awaited snapshot.
      publish({ type: 'lifecycle_update', lifecycle: { revision: 2, operation: null, paused: true, queue: [] } });
      expect(readState).toHaveBeenCalledTimes(4);
      expect(pending()).toBe(true);
      expect(ends).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
      finishFresh({ pendingMessageCount: 0 });
      await ending;
      expect(ends).toHaveBeenCalledTimes(1);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(pending()).toBe(false);
      finishOld({ pendingMessageCount: 1 });
      await Promise.resolve();
      expect(pending()).toBe(false);
    } finally {
      await host.shutdown();
    }
  });
  it('admits extension-generated user and custom content internally with explicit delivery', async () => {
    const { actions, runtime, emit } = await loadedHost([]);
    const content = [
      { type: 'text' as const, text: 'voice' },
      { type: 'image' as const, data: 'encoded', mimeType: 'image/png' },
    ];
    actions.sendUserMessage(content, { deliverAs: 'steer' });
    await vi.waitFor(() =>
      expect(runtime.submitInternalMessage).toHaveBeenCalledWith(
        { role: 'user', content, timestamp: expect.any(Number) },
        'steer',
      ),
    );
    expect(runtime.followUp).not.toHaveBeenCalled();
    actions.sendUserMessage('queued', { deliverAs: 'followUp' });
    await vi.waitFor(() =>
      expect(runtime.submitInternalMessage).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'user', content: 'queued' }),
        'followUp',
      ),
    );
    actions.sendUserMessage('plain');
    await vi.waitFor(() =>
      expect(runtime.submitInternalMessage).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'user', content: 'plain' }),
        'followUp',
      ),
    );
    actions.sendUserMessage('/profile selected', { deliverAs: 'followUp', expandPromptTemplates: true });
    await vi.waitFor(() => expect(runtime.dispatchCommand).toHaveBeenCalledWith('/profile selected'));
    expect(runtime.submitInternalMessage).toHaveBeenCalledTimes(3);
    await emit({ type: 'run_start', lane: 'main', operationId: 'op', runId: 'run', startedAt: Date.now() } as never);
    actions.sendMessage({ customType: 'notice', content: 'custom', display: true }, { deliverAs: 'steer' });
    await vi.waitFor(() =>
      expect(runtime.submitInternalMessage).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'custom', content: 'custom' }),
        'steer',
      ),
    );
    expect(runtime.submitUserPrompt).not.toHaveBeenCalled();
    expect(runtime.submitPrompt).not.toHaveBeenCalled();
    expect(runtime.followUp).not.toHaveBeenCalled();
    expect(runtime.steer).not.toHaveBeenCalled();
  });

  it('defaults streaming custom messages to steer and honors explicit followUp', async () => {
    const { actions, runtime, emit } = await loadedHost([]);
    await emit({ type: 'run_start', lane: 'main', runId: 'run-1', startedAt: CREATED_AT });
    actions.sendMessage({ customType: 'notice', content: 'default', display: true });
    actions.sendMessage({ customType: 'notice', content: 'follow-up', display: true }, { deliverAs: 'followUp' });
    await vi.waitFor(() => expect(runtime.submitInternalMessage).toHaveBeenCalledTimes(2));
    expect(runtime.submitInternalMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ content: 'default' }),
      'steer',
    );
    expect(runtime.submitInternalMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ content: 'follow-up' }),
      'followUp',
    );
  });

  it.each([
    [false, undefined],
    [false, false],
    [false, true],
    [true, undefined],
    [true, false],
    [true, true],
  ] as const)('forwards nextTurn unchanged (streaming=%s, triggerTurn=%s)', async (streaming, triggerTurn) => {
    const { actions, runtime, emit } = await loadedHost([]);
    if (streaming) await emit({ type: 'run_start', lane: 'main', runId: 'run-1', startedAt: CREATED_AT });
    actions.sendMessage(
      { customType: 'notice', content: 'staged', display: true },
      { deliverAs: 'nextTurn', ...(triggerTurn === undefined ? {} : { triggerTurn }) },
    );
    await vi.waitFor(() => expect(runtime.submitInternalMessage).toHaveBeenCalledTimes(1));
    expect(runtime.submitInternalMessage).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'custom', customType: 'notice', content: 'staged', display: true }),
      'nextTurn',
    );
    expect(runtime.appendMessage).not.toHaveBeenCalled();
    expect(runtime.submitPrompt).not.toHaveBeenCalled();
    expect(runtime.submitUserPrompt).not.toHaveBeenCalled();
  });

  it('appends non-nextTurn custom messages when triggerTurn is false', async () => {
    const { actions, runtime, emit } = await loadedHost([]);
    await emit({ type: 'run_start', lane: 'main', runId: 'run-1', startedAt: CREATED_AT });
    actions.sendMessage(
      { customType: 'notice', content: 'append-only', display: true },
      { deliverAs: 'followUp', triggerTurn: false },
    );
    await vi.waitFor(() => expect(runtime.appendMessage).toHaveBeenCalledTimes(1));
    expect(runtime.submitInternalMessage).not.toHaveBeenCalled();
  });

  it('rejects streaming user messages without an explicit delivery mode', async () => {
    const notice = vi.fn();
    const { actions, runtime, emit } = await loadedHost([], undefined, new Map(), notice);
    await emit({ type: 'run_start', lane: 'main', runId: 'run-1', startedAt: CREATED_AT });
    actions.sendUserMessage('ambiguous');
    await vi.waitFor(() => expect(notice).toHaveBeenCalledWith(expect.stringContaining('deliverAs')));
    expect(runtime.submitInternalMessage).not.toHaveBeenCalled();
  });

  it('exposes every registered tool until a restriction narrows the set', async () => {
    const { host, actions } = await loadedHost(['alpha', 'beta']);

    expect(host.tools.map((tool) => tool.name)).toEqual(['alpha', 'beta']);
    expect(actions.getActiveTools()).toEqual(['alpha', 'beta']);
  });

  // setActiveTools used to throw, which left every PoToolRestriction inert and leaked mode-gated
  // tools such as narrate into sessions whose mode was off.
  it('hides a tool and its prompt guidance once setActiveTools drops it', async () => {
    const onActiveToolsChanged = vi.fn();
    const { host, actions } = await loadedHost(['alpha', 'beta'], onActiveToolsChanged);

    actions.setActiveTools(['alpha']);

    expect(host.tools.map((tool) => tool.name)).toEqual(['alpha']);
    expect(host.toolGuidance.map((entry) => entry.name)).toEqual(['alpha']);
    expect(actions.getActiveTools()).toEqual(['alpha']);
    expect(onActiveToolsChanged).toHaveBeenCalledTimes(1);
  });

  // refreshTools used to replace the runtime tools with Pi tools alone, dropping every package tool.
  it('rebuilds the merged surface on refreshTools instead of replacing runtime tools', async () => {
    const onActiveToolsChanged = vi.fn();
    const { actions } = await loadedHost(['alpha'], onActiveToolsChanged);

    actions.refreshTools();

    expect(onActiveToolsChanged).toHaveBeenCalledTimes(1);
  });

  // Extensions reset their tools in session_shutdown, after the session runtime is disposed.
  it('stops asking for tool rebuilds once shutdown begins', async () => {
    const onActiveToolsChanged = vi.fn();
    const { host, actions } = await loadedHost(['alpha', 'beta'], onActiveToolsChanged);

    await host.shutdown();
    actions.setActiveTools(['alpha']);
    actions.refreshTools();

    expect(actions.getActiveTools()).toEqual(['alpha']);
    expect(onActiveToolsChanged).not.toHaveBeenCalled();
  });

  it('restores a tool when the restriction releases it', async () => {
    const { host, actions } = await loadedHost(['alpha', 'beta']);

    actions.setActiveTools([]);
    expect(host.tools).toEqual([]);
    expect(host.toolGuidance).toEqual([]);

    actions.setActiveTools(['alpha', 'beta']);
    expect(host.tools.map((tool) => tool.name)).toEqual(['alpha', 'beta']);
  });

  it('drops a name the host never registered rather than resurrecting it', async () => {
    const { host, actions } = await loadedHost(['alpha']);

    actions.setActiveTools(['alpha', 'ghost']);

    expect(host.tools.map((tool) => tool.name)).toEqual(['alpha']);
  });

  // The Po extension runner host opens its session from this event, and
  // PO_TOOL_SURFACE_SERVICE is provided there. Without the emit every
  // PoToolRestriction stayed inert on this runtime, so mode-gated tools such
  // as narrate and plan mode's excluded write stayed active.
  it('starts the Pi session so extension restrictions can take effect', async () => {
    const started = vi.fn();
    await loadedHost(['alpha'], undefined, new Map([['session_start', [started]]]));

    expect(started).toHaveBeenCalledTimes(1);
    expect(started.mock.calls[0]?.[0]).toMatchObject({ type: 'session_start', reason: 'startup' });
  });

  // Admission, not visibility. The harness keeps the list it was last given, so
  // a dropped name stays dispatchable until the next replaceTools. The package
  // path refuses the same way.
  it('refuses a captured tool whose name left the active set', async () => {
    const { host, actions } = await loadedHost(['alpha', 'beta']);
    const beta = host.tools.find((tool) => tool.name === 'beta')!;

    actions.setActiveTools(['alpha']);

    await expect(
      beta.execute(
        'call-1',
        {},
        () => {},
        undefined as never,
        undefined as never,
        {
          abortSignal: undefined,
        } as never,
      ),
    ).rejects.toThrow("Tool 'beta' is no longer active");
  });
});

function messageEntry(id: string, message: AgentMessage, parentId: string | null = null): Entry {
  return { id, parentId, seq: 1, timestamp: CREATED_AT, type: 'message', message };
}

describe('Pi lifecycle events in the headless host', () => {
  it('dispatches agent, turn, message and tool events in Pi order without rereading history', async () => {
    const seen: string[] = [];
    const branchAtTurnEnd: string[][] = [];
    const turnEndBoundaries: Array<{
      messageEntryId: string;
      toolResultEntryIds: string[];
      outcome: string;
      contextMessages: AgentMessage[];
      canContinue: boolean;
    }> = [];
    const handlers = new Map<string, unknown>();
    for (const type of [
      'agent_start',
      'turn_start',
      'message_start',
      'message_end',
      'tool_execution_start',
      'tool_execution_update',
      'tool_execution_end',
      'turn_end',
      'agent_end',
      'agent_settled',
    ]) {
      handlers.set(type, [
        vi.fn((event: { type: string; [key: string]: unknown }, context: { sessionManager: SessionManager }) => {
          seen.push(event.type);
          if (event.type === 'turn_end') {
            branchAtTurnEnd.push(context.sessionManager.getBranch().map((entry) => entry.id));
            if (
              typeof event.messageEntryId === 'string' &&
              Array.isArray(event.toolResultEntryIds) &&
              typeof event.outcome === 'string' &&
              typeof event.context === 'object' &&
              event.context !== null &&
              'contextMessages' in event.context &&
              'canContinue' in event.context &&
              Array.isArray(event.context.contextMessages) &&
              event.context.contextMessages.every((message) => typeof message === 'object' && message !== null) &&
              typeof event.context.canContinue === 'boolean'
            ) {
              turnEndBoundaries.push({
                messageEntryId: event.messageEntryId,
                toolResultEntryIds: event.toolResultEntryIds.filter(
                  (entryId): entryId is string => typeof entryId === 'string',
                ),
                outcome: event.outcome,
                contextMessages: event.context.contextMessages,
                canContinue: event.context.canContinue,
              });
            }
          }
        }),
      ]);
    }
    const { emit, readEntries, readEntriesFrom } = await loadedHost([], undefined, handlers);
    const user: Extract<AgentMessage, { role: 'user' }> = {
      role: 'user',
      content: 'hello',
      timestamp: CREATED_AT,
    };
    const assistant: Extract<AgentMessage, { role: 'assistant' }> = {
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: CREATED_AT,
    };

    await emit({ type: 'run_start', lane: 'main', runId: 'run-1', startedAt: CREATED_AT });
    await emit({ type: 'turn_start', lane: 'main', runId: 'run-1', turnId: 'turn-1' });
    await emit({ type: 'message_start', lane: 'main', runId: 'run-1', message: user });
    await emit({ type: 'message_end', lane: 'main', runId: 'run-1', message: user, entryId: 'user-1' });
    await emit({ type: 'entry_appended', lane: 'main', entry: messageEntry('user-1', user) });
    await emit({
      type: 'tool_execution_start',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-1',
      toolCallId: 'tool-1',
      toolName: 'read',
      args: { path: 'README.md' },
    });
    await emit({
      type: 'tool_execution_update',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-1',
      toolCallId: 'tool-1',
      toolName: 'read',
      partialResult: { content: [{ type: 'text', text: 'partial' }], details: undefined },
    });
    await emit({
      type: 'tool_execution_end',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-1',
      toolCallId: 'tool-1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'complete' }], details: undefined },
      isError: false,
      terminate: false,
    });
    await emit({ type: 'message_start', lane: 'main', runId: 'run-1', message: assistant });
    await emit({ type: 'message_end', lane: 'main', runId: 'run-1', message: assistant, entryId: 'assistant-1' });
    await emit({
      type: 'entry_appended',
      lane: 'main',
      entry: messageEntry('assistant-1', assistant, 'user-1'),
    });
    await emit({
      type: 'turn_end',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-1',
      message: assistant,
      toolResults: [],
    });
    await emit({
      type: 'run_end',
      lane: 'main',
      runId: 'run-1',
      fromTipId: null,
      tipId: 'assistant-1',
      endedAt: CREATED_AT,
      status: 'completed',
    });

    expect(seen).toEqual([
      'agent_start',
      'turn_start',
      'message_start',
      'message_end',
      'tool_execution_start',
      'tool_execution_update',
      'tool_execution_end',
      'message_start',
      'message_end',
      'turn_end',
      'agent_end',
      'agent_settled',
    ]);
    expect(branchAtTurnEnd).toEqual([['user-1', 'assistant-1']]);
    expect(turnEndBoundaries).toEqual([
      {
        messageEntryId: 'assistant-1',
        toolResultEntryIds: [],
        outcome: 'completed',
        contextMessages: [user, assistant],
        canContinue: false,
      },
    ]);
    expect(readEntries).not.toHaveBeenCalled();
    expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(1);
  });

  it('refreshes checkpoint entries before context hooks without duplicating mirrored state', async () => {
    let manager: SessionManager | undefined;
    const hook = vi.fn((_event: unknown, context: { sessionManager: SessionManager }) => {
      manager = context.sessionManager;
    });
    const { host, entries, readEntriesFrom } = await loadedHost([], undefined, new Map([['context', [hook]]]));
    const checkpoint: Entry = {
      id: 'checkpoint',
      parentId: null,
      seq: 1,
      timestamp: CREATED_AT,
      type: 'message',
      message: {
        role: 'custom',
        customType: 'fixture-checkpoint',
        content: 'summary',
        display: false,
        details: { requestId: 'checkpoint-1' },
        timestamp: CREATED_AT,
      },
    };
    try {
      // The native commit is visible even while journal event publication is still pending.
      entries.push(checkpoint);
      await host.transformContext([]);
      expect(manager!.getBranch()).toContainEqual(
        expect.objectContaining({ type: 'custom_message', customType: 'fixture-checkpoint' }),
      );
      manager!.appendCustomEntry('fixture-state', { ready: true });
      await vi.waitFor(() => expect(entries).toHaveLength(2));
      await host.transformContext([]);
      await host.transformContext([]);
      expect(readEntriesFrom).toHaveBeenCalledWith(2);
      expect(
        manager!.getBranch().filter((entry) => entry.type === 'custom' && entry.customType === 'fixture-state'),
      ).toHaveLength(1);
    } finally {
      await host.shutdown();
    }
  });
  it('backfills all raw-record positions before ordered context handlers, without event-driven watermarks', async () => {
    const user: AgentMessage = { role: 'user', content: 'input', timestamp: CREATED_AT };
    const added = ['first', 'second', 'with-system'].map((content): AgentMessage => ({
      role: 'user',
      content,
      timestamp: CREATED_AT,
    }));
    let manager!: SessionManager;
    const seen: string[] = [];
    const inputs: AgentMessage[][] = [];
    const handlers = new Map<string, unknown>([
      [
        'context',
        [
          (event: { messages: AgentMessage[] }, context: { sessionManager: SessionManager }) => {
            manager = context.sessionManager;
            seen.push('first');
            inputs.push([...event.messages]);
            return { messages: [...event.messages, added[0]!] };
          },
          (event: { messages: AgentMessage[] }) => {
            seen.push('second');
            inputs.push([...event.messages]);
            return { messages: [...event.messages, added[1]!] };
          },
        ],
      ],
      [
        'context_with_system',
        [
          (event: { messages: AgentMessage[] }) => {
            seen.push('with-system');
            inputs.push([...event.messages]);
            return { messages: [...event.messages, added[2]!] };
          },
        ],
      ],
    ]);
    const first = messageEntry('1', user);
    const { host, runtime, entries, emit, readEntries, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      handlers,
      undefined,
      (_runtime, entries) => entries.push(first),
    );
    try {
      const input = [user];
      expect(await host.transformContext(input)).toEqual([user, ...added]);
      expect(input).toEqual([user]);
      expect(seen).toEqual(['first', 'second', 'with-system']);
      expect(inputs).toEqual([[user], [user, added[0]], [user, added[0], added[1]]]);
      expect(readEntries).not.toHaveBeenCalled();
      expect(readEntriesFrom.mock.calls).toEqual([[0], [1]]);

      const boundary = ['2', '2:1', '2:2'].map((id): Entry => ({ ...messageEntry(id, user, '1'), seq: 2 }));
      entries.push(...boundary);
      await emit({ type: 'entry_appended', entry: boundary[0]! }); // Only position zero is published.
      await host.transformContext(input);
      const lookups = vi.spyOn(manager, 'getEntry');
      const next = ['3', '3:1'].map((id): Entry => ({ ...messageEntry(id, user, '2'), seq: 3 }));
      entries.push(...next, { ...messageEntry('4', user, '3'), seq: 4 });
      await emit({ type: 'entry_appended', entry: next[0]! });
      await host.transformContext(input); // Record 4 is committed before its event is published.
      for (const entry of boundary) expect(lookups).toHaveBeenCalledWith(entry.id);
      const branchReads = vi.spyOn(manager, 'getBranch');
      await host.transformContext(input);
      expect(branchReads).not.toHaveBeenCalled(); // The non-empty guard only reads the leaf.
      branchReads.mockRestore();
      expect(readEntries).not.toHaveBeenCalled();
      expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(1);
      expect(readEntriesFrom.mock.calls.map(([seq]) => seq).filter((seq) => seq !== 0)).toEqual([1, 1, 2, 4]);
      const full = await createBridgedSessionManager(runtime, '/workspace/project', undefined, entries);
      expect(manager.getEntries()).toEqual(full.getEntries());
      expect(manager.getBranch()).toEqual(full.getBranch());
      expect(seen).toEqual(Array.from({ length: 4 }, () => ['first', 'second', 'with-system']).flat());
    } finally {
      await host.shutdown();
    }
  });

  it.each(['missing', 'mismatched'] as const)('full-sweeps a %s oldest inclusive boundary', async (boundary) => {
    let manager!: SessionManager;
    const hook = (_event: unknown, context: { sessionManager: SessionManager }) => {
      manager = context.sessionManager;
    };
    const user: AgentMessage = { role: 'user', content: 'input', timestamp: CREATED_AT };
    const first = messageEntry('1', user);
    const { host, runtime, entries, readEntries, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map([['context', [hook]]]),
      undefined,
      (_runtime, entries) => entries.push(first),
    );
    try {
      await host.transformContext([]);
      const next: Entry = { ...messageEntry('2', user, '1'), seq: 2 };
      entries.push(next);
      readEntriesFrom.mockResolvedValueOnce({ entries: boundary === 'missing' ? [] : [next], leafId: next.id });
      await host.transformContext([]);
      expect(readEntries).not.toHaveBeenCalled();
      expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(2);
      const full = await createBridgedSessionManager(runtime, '/workspace/project', undefined, entries);
      expect(manager.getEntries()).toEqual(full.getEntries());
      await host.transformContext([]);
      expect(readEntriesFrom.mock.calls.map(([seq]) => seq).filter((seq) => seq !== 0)).toEqual([1, 1, 2]);
    } finally {
      await host.shutdown();
    }
  });

  it('does not advance after read, append, branch or clone failures', async () => {
    let manager!: SessionManager;
    const hook = (_event: unknown, context: { sessionManager: SessionManager }) => {
      manager = context.sessionManager;
    };
    const user: AgentMessage = { role: 'user', content: 'input', timestamp: CREATED_AT };
    const { host, entries, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map([['context', [hook]]]),
      undefined,
      (_runtime, entries) => entries.push(messageEntry('1', user)),
    );
    try {
      await host.transformContext([]);
      entries.push({ ...messageEntry('2', user, '1'), seq: 2 });
      readEntriesFrom.mockRejectedValueOnce(new Error('read failed'));
      await expect(host.transformContext([])).rejects.toThrow('read failed');
      const lookup = vi.spyOn(manager, 'getEntry');
      lookup.mockImplementationOnce(() => {
        throw new Error('append failed');
      });
      await expect(host.transformContext([])).rejects.toThrow('append failed');
      const branch = vi.spyOn(manager, 'branch');
      branch.mockImplementationOnce(() => {
        throw new Error('branch failed');
      });
      await expect(host.transformContext([])).rejects.toThrow('branch failed');
      // Native hooks may introduce legal noncloneable custom details after the runtime snapshot.
      await expect(
        host.transformContext([
          {
            role: 'custom',
            customType: 'native',
            content: 'input',
            display: false,
            details: { callback: () => undefined },
            timestamp: CREATED_AT,
          },
        ]),
      ).rejects.toMatchObject({ name: 'DataCloneError' });
      await host.transformContext([]);
      expect(readEntriesFrom.mock.calls.map(([seq]) => seq).filter((seq) => seq !== 0)).toEqual([1, 1, 1, 1, 1, 1]);
      await host.transformContext([]);
      expect(readEntriesFrom).toHaveBeenLastCalledWith(2);
    } finally {
      await host.shutdown();
    }
  });

  it.each(['completed', 'failed', 'aborted'] as const)(
    'full-sweeps changed lanes and both navigation edges (%s)',
    async (status) => {
      const user: AgentMessage = { role: 'user', content: 'input', timestamp: CREATED_AT };
      const { host, runtime, entries, emit, readEntries, readEntriesFrom } = await loadedHost(
        [],
        undefined,
        new Map(),
        undefined,
        (_runtime, entries) => entries.push(messageEntry('1', user)),
      );
      try {
        await host.transformContext([]);
        await host.transformContext([]);
        // The conversation changed before its navigation events reached the host, even with a shared boundary.
        Object.defineProperty(runtime, 'conversationId', { value: '2' });
        entries.push({ ...messageEntry('2', user, '1'), seq: 2 });
        await host.transformContext([]);
        expect(readEntries).not.toHaveBeenCalled();
        expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(2);
        await emit({ type: 'navigation_start' });
        await host.transformContext([]);
        expect(readEntries).not.toHaveBeenCalled();
        expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(3);
        await emit({ type: 'navigation_end', status, tipId: '2', fromTipId: '1' });
        await host.transformContext([]);
        expect(readEntries).not.toHaveBeenCalled();
        expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(status === 'completed' ? 5 : 4);
        await host.transformContext([]);
        expect(readEntriesFrom.mock.calls.map(([seq]) => seq).filter((seq) => seq !== 0)).toEqual([1, 1, 2]);
      } finally {
        await host.shutdown();
      }
    },
  );

  it('fences a late cold read across resets even when the watermark was already undefined', async () => {
    const first = messageEntry('1', { role: 'user', content: 'input', timestamp: CREATED_AT });
    const { host, emit, readEntries, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map(),
      undefined,
      (_runtime, entries) => entries.push(first),
    );
    let finish!: (raw: Awaited<ReturnType<DirectHarnessRuntime['readEntries']>>) => void;
    try {
      await emit({ type: 'navigation_start' }); // Clear the opening watermark before the cold read.
      readEntriesFrom.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const old = host.transformContext([]);
      await emit({ type: 'navigation_start' });
      await emit({ type: 'navigation_end', status: 'aborted', tipId: '1', fromTipId: '1' });
      finish({ entries: [first], leafId: first.id });
      await old;
      await host.transformContext([]);
      expect(readEntries).not.toHaveBeenCalled();
      expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(3);
      expect(readEntriesFrom.mock.calls.filter(([seq]) => seq !== 0)).toHaveLength(0);
      await host.transformContext([]);
      expect(readEntriesFrom).toHaveBeenLastCalledWith(1);
    } finally {
      await host.shutdown();
    }
  });

  it('retries compactions after an empty starting branch and keeps null-leaf reads unchanged', async () => {
    const user: AgentMessage = { role: 'user', content: 'kept', timestamp: CREATED_AT };
    const compaction: Entry = {
      type: 'compaction',
      id: '1',
      parentId: null,
      seq: 1,
      timestamp: CREATED_AT,
      summary: 'summary',
      tokensBefore: 10,
      retainedTail: [user],
      fromHook: false,
    };
    let manager!: SessionManager;
    const hook = (_event: unknown, context: { sessionManager: SessionManager }) => {
      manager = context.sessionManager;
    };
    const { host, entries, readEntries, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map([['context', [hook]]]),
      undefined,
      (_runtime, entries) => entries.push(compaction),
    );
    try {
      await host.transformContext([]);
      expect(manager.getLeafId()).toBeNull();
      entries.push({ ...messageEntry('2', user, '1'), seq: 2 });
      await host.transformContext([]);
      expect(manager.getEntry('1')).toBeUndefined();
      await host.transformContext([]); // Starting empty previously must not skip this retry.
      expect(readEntries).not.toHaveBeenCalled();
      expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(4);
      expect(readEntriesFrom.mock.calls.filter(([seq]) => seq !== 0)).toHaveLength(0);
      expect(manager.getEntry('1')).toMatchObject({ type: 'compaction', firstKeptEntryId: '2' });
      expect(manager.getBranch().map((entry) => entry.id)).toEqual(['1', '2']);
      await host.transformContext([]);
      expect(readEntriesFrom).toHaveBeenLastCalledWith(2);
      const branch = manager.getBranch();
      readEntriesFrom.mockResolvedValueOnce({ entries: [], leafId: null });
      readEntriesFrom.mockResolvedValueOnce({ entries: [], leafId: null });
      await host.transformContext([]);
      expect(manager.getBranch()).toEqual(branch); // Old transformContext never reset a null leaf.
    } finally {
      await host.shutdown();
    }
  });

  it('uses the first-entry fallback for a nonempty compaction before later messages exist', async () => {
    const user: AgentMessage = { role: 'user', content: 'kept', timestamp: CREATED_AT };
    const compaction: Entry = {
      type: 'compaction',
      id: '2',
      parentId: '1',
      seq: 2,
      timestamp: CREATED_AT,
      summary: 'summary',
      tokensBefore: 10,
      retainedTail: [user, user],
      fromHook: false,
    };
    let manager!: SessionManager;
    const hook = (_event: unknown, context: { sessionManager: SessionManager }) => {
      manager = context.sessionManager;
    };
    const { host, entries, readEntries, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map([['context', [hook]]]),
      undefined,
      (_runtime, entries) => entries.push(messageEntry('1', user)),
    );
    try {
      entries.push(compaction);
      await host.transformContext([]);
      // A tail longer than the branch still falls back to its first entry, rather than skipping.
      expect(manager.getEntry('2')).toMatchObject({ type: 'compaction', firstKeptEntryId: '1' });
      expect(manager.getBranch().map((entry) => entry.id)).toEqual(['1', '2']);
      expect(readEntries).not.toHaveBeenCalled();
      expect(readEntriesFrom.mock.calls.map(([seq]) => seq)).toEqual([0, 1, 1]);

      entries.push({ ...messageEntry('3', user, '2'), seq: 3 }, { ...messageEntry('4', user, '3'), seq: 4 });
      await host.transformContext([]);
      expect(manager.getEntry('2')).toMatchObject({ type: 'compaction', firstKeptEntryId: '1' });
      expect(manager.getBranch().map((entry) => entry.id)).toEqual(['1', '2', '3', '4']);
      await host.transformContext([]);
      expect(readEntriesFrom.mock.calls.map(([seq]) => seq)).toEqual([0, 1, 1, 2, 4]);
    } finally {
      await host.shutdown();
    }
  });

  it.each([true, false])('preserves pending aliases (opening=%s)', async (opening) => {
    const user: AgentMessage = { role: 'user', content: 'input', timestamp: CREATED_AT };
    let manager!: SessionManager;
    const hook = (_event: unknown, context: { sessionManager: SessionManager }) => {
      manager = context.sessionManager;
    };
    const { host, runtime, actions, entries, emit, readEntriesFrom } = await loadedHost(
      [],
      undefined,
      new Map([['session_start', [hook]]]),
      undefined,
      (_runtime, entries) => entries.push(messageEntry('1', user)),
    );
    let acknowledge!: (id: string) => void;
    try {
      if (!opening) await host.transformContext([]);
      const write = vi.spyOn(runtime, 'appendCustomEntry').mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            acknowledge = resolve;
          }),
      );
      const localId = manager.appendCustomEntry('fixture-state', { ready: true });
      const mirror: Entry = {
        type: 'custom',
        id: '2',
        parentId: '1',
        seq: 2,
        timestamp: CREATED_AT,
        customType: 'fixture-state',
        data: { ready: true },
      };
      entries.push(mirror, { ...messageEntry('3', user, '2'), seq: 3 });
      await host.transformContext([]); // The mirror is committed, but its acknowledgement is pending.
      expect(manager.getEntry('3')?.parentId).toBe(localId);
      expect(manager.getEntries().filter((entry) => entry.type === 'custom')).toHaveLength(1);
      const setLabel = vi.fn(async () => undefined);
      runtime.setLabel = setLabel;
      actions.setLabel(localId, 'ready');
      expect(setLabel).toHaveBeenCalledWith('2', 'ready');
      acknowledge(mirror.id);
      await emit({ type: 'entry_appended', entry: mirror });
      await host.transformContext([]);
      expect(readEntriesFrom.mock.calls.map(([seq]) => seq)).toEqual(opening ? [0, 0, 3] : [0, 1, 1, 3]);
      expect(manager.getEntries().map((entry) => entry.id)).toEqual(['1', localId, '3']);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      acknowledge?.('2');
      await host.shutdown();
    }
  });

  it('does not read compaction history without Pi compaction handlers', async () => {
    const { host, emit, readEntries, readEntriesFrom } = await loadedHost([]);
    readEntries.mockClear();
    try {
      await host.beforeCompaction({} as HookMap['before_compaction']['event']);
      await emit({ type: 'compaction_end', status: 'completed', reason: 'manual', entryId: '2' });
      expect(readEntries).not.toHaveBeenCalled();
      expect(readEntriesFrom.mock.calls.filter(([seq]) => seq !== 0)).toHaveLength(0);
    } finally {
      await host.shutdown();
    }
  });

  it('names the cut the harness chose to a compaction handler, not the tip', async () => {
    const hook = vi.fn((_event: { preparation: { firstKeptEntryId: string } }) => undefined);
    const { host, readEntriesFrom } = await loadedHost([], undefined, new Map([['session_before_compact', [hook]]]));
    const entries = ['first', 'second', 'third'].map((id, index, ids): Entry => ({
      id,
      parentId: ids[index - 1] ?? null,
      seq: index + 1,
      timestamp: CREATED_AT,
      type: 'message',
      message: { role: 'user', content: [{ type: 'text', text: id }], timestamp: 1 },
    }));
    try {
      readEntriesFrom.mockResolvedValue({ entries, leafId: 'third' });
      await host.beforeCompaction({
        reason: 'threshold',
        preparation: {
          entries,
          messages: [],
          tokensBefore: 0,
          retainedTail: [],
          firstKeptEntryId: 'second',
          messagesToSummarize: [],
          turnPrefixMessages: [],
          isSplitTurn: false,
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
          settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
        },
      });
      expect(hook.mock.calls[0]![0].preparation.firstKeptEntryId).toBe('second');
    } finally {
      await host.shutdown();
    }
  });
  it.each(['plain', 'compacted', 'new marker'])(
    'reuses the first SQLite context boundary unless the window changed (%s)',
    async (history) => {
      const cwd = temporaryRoot();
      const platform = createNodePlatform({ sessionsRoot: path.join(cwd, 'sessions') });
      let store = await platform.sessions.open({ sessionId: 'pi-fixture' }, BACKGROUND_CONTEXT);
      const openRuntime = () =>
        createDirectHarnessRuntime({
          platform,
          cwd,
          models: {
            getModel: () => undefined,
            streamSimple: vi.fn(),
            complete: vi.fn(),
            getAuth: vi.fn(),
            getModels: () => [],
            getAvailable: async () => [],
          } as unknown as Models,
          durableStorage: store.storage,
        });
      let runtime = await openRuntime();
      let host: ReturnType<typeof createPiExtensionHost> | undefined;
      try {
        const pin = await runtime.appendCustomEntry('fixture.pin', { state: true });
        const fork = await runtime.harness.commit(async (tx) => {
          let kept = '';
          for (let i = 0; i < 512; i++) {
            const row = await tx.appendEntry(runtime.lane.id, {
              kind: 'fixture.message',
              model: [{ role: 'user', content: 'x'.repeat(512), timestamp: CREATED_AT }],
            });
            if (i === 192) kept = String(row.id);
            if (history === 'compacted' && i === 448)
              await tx.appendEntry(runtime.lane.id, {
                kind: 'po.entry',
                data: {
                  type: 'compaction',
                  summary: 'summary',
                  tokensBefore: 100,
                  fromHook: false,
                  retainedTail: [],
                  firstKeptEntryId: kept,
                },
              });
          }
          const tip = await tx.appendEntry(runtime.lane.id, {
            kind: 'fixture.multi',
            model: ['one', 'two'].map((content) => ({ role: 'user' as const, content, timestamp: CREATED_AT })),
          });
          await tx.appendEntry(runtime.lane.id, { kind: 'fixture.discarded' });
          return tip.id;
        }, BACKGROUND_CONTEXT);
        await runtime.navigateTree(String(fork));
        await runtime.dispose();
        await store.release(BACKGROUND_CONTEXT);
        store = await platform.sessions.open({ sessionId: 'pi-fixture', existing: true }, BACKGROUND_CONTEXT);
        runtime = await openRuntime();
        initTheme(undefined, false);
        const context = vi.fn();
        host = createPiExtensionHost(
          {
            files,
            cwd,
            agentDir: cwd,
            models: {} as ModelRuntime,
            settings: SettingsManager.inMemory(),
            runtime,
            preload: {
              extensions: [stubExtension([], new Map([['context', [context]]]))],
              errors: [],
              runtime: createExtensionRuntime(),
            },
            getModel: () => undefined,
            getThinkingLevel: () => 'off',
            client: () => undefined,
          },
          asyncContext,
        );
        const scan = vi.spyOn(store.storage, 'scanEntries');
        const measure = async (fn: () => Promise<unknown>) => {
          scan.mockClear();
          await fn();
          const rows = (await Promise.all(scan.mock.results.map((result) => result.value))).flatMap(
            (page) => page.items,
          );
          return { scans: scan.mock.calls.length, rows: rows.length, bytes: Buffer.byteLength(JSON.stringify(rows)) };
        };
        const open = await measure(() => host!.load());
        if (history === 'new marker') {
          const message = { role: 'user' as const, content: 'new window', timestamp: CREATED_AT };
          await runtime.harness.commit(
            (tx) =>
              tx.appendEntry(runtime.lane.id, {
                kind: 'po.entry',
                head: 'self',
                model: [message],
                data: { type: 'message', message },
              }),
            BACKGROUND_CONTEXT,
          );
        }
        const first = await measure(() => host!.transformContext([]));
        const manager = context.mock.calls[0]![1].sessionManager as SessionManager;
        expect(manager.getEntry(pin)).toBeDefined();
        if (history === 'new marker') {
          expect(manager.getEntry(fork + ':1')).toBeUndefined();
          expect(manager.getBranch().map((entry) => entry.type)).toEqual(['custom', 'message']);
          return;
        }
        expect(first.bytes).toBeLessThan(open.bytes);
        expect(manager.getEntry(fork + ':1')).toBeDefined();
        expect(open.rows).toBeGreaterThan(256);
        expect(first).toMatchObject({ scans: 2, rows: 2 });
      } finally {
        await host?.shutdown();
        await runtime.dispose();
        await store.release(BACKGROUND_CONTEXT);
      }
    },
  );
  it('applies custom context checkpoints to real durable model input', async () => {
    const model: Model<Api> = {
      id: 'fixture',
      name: 'Fixture',
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'http://localhost',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 65536,
      maxTokens: 256,
    };
    const inputs: unknown[] = [];
    const answer = {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: 'done' }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: 'stop' as const,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: CREATED_AT,
    };
    const models = {
      getModels: () => [model],
      getAvailable: async () => [model],
      getModel: () => model,
      streamSimple: (_model: unknown, input: unknown) => {
        inputs.push(input);
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: answer });
        stream.push({ type: 'done', reason: 'stop', message: answer });
        stream.end();
        return stream;
      },
      complete: vi.fn(),
      getAuth: vi.fn(),
    } as unknown as Models;
    const contextHook = vi.fn((event: { messages: AgentMessage[] }) => {
      const index = event.messages.findLastIndex(
        (message) =>
          message.role === 'custom' &&
          message.customType === 'fixture-checkpoint' &&
          typeof message.details === 'object' &&
          message.details !== null &&
          'requestId' in message.details &&
          message.details.requestId === 'checkpoint-1',
      );
      if (index < 0) return undefined;
      return {
        messages: [
          { role: 'compactionSummary', summary: 'compact summary', tokensBefore: 100, timestamp: CREATED_AT },
          ...event.messages.slice(index + 1),
        ],
      };
    });
    const preload: LoadExtensionsResult = {
      extensions: [stubExtension([], new Map([['context', [contextHook]]]))],
      errors: [],
      runtime: createExtensionRuntime(),
    };
    let host: ReturnType<typeof createPiExtensionHost> | undefined;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: temporaryRoot(),
      durableStorage: new MemoryStorage(),
      models,
      model,
      compaction: { enabled: false },
      transformContext: async (event) => ({ messages: await host!.transformContext(event.messages) }),
    });
    initTheme(undefined, false);
    host = createPiExtensionHost(
      {
        files,
        cwd: '/tmp',
        agentDir: '/tmp/.pi',
        models: models as unknown as ModelRuntime,
        settings: SettingsManager.inMemory(),
        runtime,
        preload,
        getModel: () => model,
        getThinkingLevel: () => 'off',
        client: () => undefined,
      },
      asyncContext,
    );
    try {
      await host.load();
      await runtime.prompt('obsolete history');
      await runtime.appendMessage({
        role: 'custom',
        customType: 'fixture-checkpoint',
        content: 'checkpoint content',
        display: false,
        details: { requestId: 'checkpoint-1' },
        timestamp: CREATED_AT,
      });
      await runtime.prompt('continue');
      expect(contextHook).toHaveBeenCalledTimes(2);
      const branch = (
        contextHook.mock.calls[1] as unknown as [unknown, { sessionManager: SessionManager }]
      )[1].sessionManager.getBranch();
      expect(branch).toContainEqual(
        expect.objectContaining({ type: 'custom_message', customType: 'fixture-checkpoint' }),
      );
      expect(JSON.stringify(inputs.at(-1))).toContain('compact summary');
      expect(JSON.stringify(inputs.at(-1))).toContain('continue');
      expect(JSON.stringify(inputs.at(-1))).not.toContain('obsolete history');
      expect(JSON.stringify(inputs.at(-1))).not.toContain('checkpoint content');

      // Exercise the suffix helper against full projection values, including more than one scan page.
      const raw = await runtime.harness.commit(async (tx) => {
        const parent = await tx.appendEntry(runtime.lane.id, { kind: 'fixture.parent' });
        const boundary = await tx.appendEntry(runtime.lane.id, {
          kind: 'fixture.multi',
          model: ['one', 'two', 'three'].map((content) => ({ role: 'user' as const, content, timestamp: CREATED_AT })),
        });
        for (let index = 0; index < 257; index++)
          await tx.appendEntry(runtime.lane.id, { kind: 'fixture.tail', data: { index } });
        return { parent: parent.id, boundary: boundary.id };
      }, BACKGROUND_CONTEXT);
      const full = await runtime.readEntries();
      const scan = vi.spyOn(runtime.lane, 'entries');
      const suffix = await runtime.readEntriesFrom(raw.boundary);
      expect(suffix).toEqual({
        entries: full.entries.filter((entry) => entry.seq >= raw.boundary),
        leafId: full.leafId,
      });
      expect(suffix.entries.slice(0, 3).map((entry) => ({ id: entry.id, parentId: entry.parentId }))).toEqual(
        [String(raw.boundary), `${raw.boundary}:1`, `${raw.boundary}:2`].map((id) => ({
          id,
          parentId: String(raw.parent),
        })),
      );
      expect(scan.mock.calls.filter(([query]) => query.minEntryId === raw.boundary)).toHaveLength(2);
      expect(scan).toHaveBeenCalledWith({ maxEntryId: raw.boundary - 1 }, 1, undefined, BACKGROUND_CONTEXT);
      scan.mockRestore();
      await expect(runtime.readEntriesFrom(-1)).rejects.toThrow('Invalid durable identifier');

      // A fork inherits the boundary but skips the other branch's newer raw records.
      await runtime.navigateTree(String(raw.boundary));
      const forkSeq = Number(await runtime.appendCustomEntry('fixture.fork-tail', { branch: true }));
      const fork = await runtime.readEntries();
      for (const seq of [0, raw.boundary, forkSeq])
        expect(await runtime.readEntriesFrom(seq)).toEqual({
          entries: fork.entries.filter((entry) => entry.seq >= seq),
          leafId: fork.leafId,
        });
      expect((await runtime.readEntriesFrom(forkSeq)).entries[0]?.parentId).toBe(String(raw.boundary));
      expect(await runtime.readEntriesFrom(forkSeq + 1)).toEqual({ entries: [], leafId: null });
      const page = await runtime.scanEntries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT);
      expect(page.items[0]?.id).toBe(forkSeq);
    } finally {
      await host.shutdown();
      await runtime.dispose();
    }
  });

  it('resolves turn boundaries against persisted entries when event messages are different objects', async () => {
    const turnEnd = vi.fn();
    const notices = vi.fn();
    const stub = stubRuntime([]);
    const preload: LoadExtensionsResult = {
      extensions: [stubExtension([], new Map([['turn_end', [turnEnd]]]))],
      errors: [],
      runtime: createExtensionRuntime(),
    };
    initTheme(undefined, false);
    const host = createPiExtensionHost(
      {
        files,
        cwd: '/workspace/project',
        agentDir: '/workspace/project/.pi',
        models: {} as unknown as ConstructorParameters<typeof ModelRegistry>[0],
        settings: SettingsManager.inMemory(),
        runtime: stub.runtime,
        preload,
        getModel: () => undefined,
        getThinkingLevel: () => 'off',
        client: () => undefined,
        onNotice: notices,
      },
      asyncContext,
    );
    await host.load();
    const assistant: Extract<AgentMessage, { role: 'assistant' }> = {
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: CREATED_AT,
    };
    const toolResult: Extract<AgentMessage, { role: 'toolResult' }> = {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: CREATED_AT,
    };
    await stub.emit({ type: 'entry_appended', lane: 'main', entry: messageEntry('assistant-1', { ...assistant }) });
    await stub.emit({
      type: 'entry_appended',
      lane: 'main',
      entry: messageEntry('tool-1', { ...toolResult }, 'assistant-1'),
    });
    await stub.emit({
      type: 'turn_end',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-1',
      message: assistant,
      toolResults: [toolResult],
    });

    expect(turnEnd).toHaveBeenCalledWith(
      expect.objectContaining({ messageEntryId: 'assistant-1', toolResultEntryIds: ['tool-1'] }),
      expect.anything(),
    );
    expect(notices).not.toHaveBeenCalled();
    expect(stub.readEntries).not.toHaveBeenCalled();

    // An old branch assistant and tool result must never satisfy a later turn.
    await stub.emit({ type: 'turn_start', lane: 'main', runId: 'run-1', turnId: 'turn-2' });
    await stub.emit({
      type: 'turn_end',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-2',
      message: assistant,
      toolResults: [],
    });
    expect(turnEnd).toHaveBeenCalledTimes(1);
    await stub.emit({ type: 'turn_start', lane: 'main', runId: 'run-1', turnId: 'turn-3' });
    await stub.emit({
      type: 'entry_appended',
      lane: 'main',
      entry: messageEntry('assistant-2', { ...assistant }, 'tool-1'),
    });
    await stub.emit({
      type: 'turn_end',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-3',
      message: assistant,
      toolResults: [toolResult],
    });
    expect(turnEnd).toHaveBeenCalledTimes(1);
    expect(notices).toHaveBeenCalledTimes(2);
    for (const stopReason of ['stop', 'error', 'aborted'] as const) {
      await stub.emit({ type: 'turn_start', lane: 'main', runId: 'run-1', turnId: stopReason });
      const message = { ...assistant, stopReason };
      await stub.emit({ type: 'entry_appended', lane: 'main', entry: messageEntry(stopReason, { ...message }) });
      await stub.emit({ type: 'turn_end', lane: 'main', runId: 'run-1', turnId: stopReason, message, toolResults: [] });
      expect(turnEnd).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messageEntryId: stopReason,
          outcome: stopReason === 'stop' ? 'completed' : stopReason,
        }),
        expect.anything(),
      );
    }
    turnEnd.mockClear();
    await host.shutdown();

    const model: Model<Api> = {
      id: 'claude',
      name: 'Fixture',
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'http://localhost',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 65536,
      maxTokens: 256,
    };
    const answers = [
      {
        ...assistant,
        stopReason: 'toolUse' as const,
        content: [{ type: 'toolCall' as const, id: 'live-call', name: 'fixture', arguments: {} }],
      },
      { ...assistant, stopReason: 'stop' as const, content: [{ type: 'text' as const, text: 'first' }] },
      { ...assistant, stopReason: 'stop' as const, content: [{ type: 'text' as const, text: 'second' }] },
    ];
    const models = {
      getModels: () => [model],
      getAvailable: async () => [model],
      getModel: () => model,
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        const answer = answers.shift()!;
        stream.push({ type: 'start', partial: answer });
        stream.push({ type: 'done', reason: answer.stopReason, message: answer });
        stream.end();
        return stream;
      },
      complete: vi.fn(),
      getAuth: vi.fn(),
    } as unknown as Models;
    const runtime = await createDirectHarnessRuntime({
      platform: createNodePlatform(),
      cwd: temporaryRoot(),
      durableStorage: new MemoryStorage(),
      models,
      model,
      compaction: { enabled: false },
      tools: [
        { name: 'fixture', description: 'test', parameters: Type.Object({}), execute: async () => ({ content: [] }) },
      ],
    });
    const liveHost = createPiExtensionHost(
      {
        files,
        cwd: '/tmp',
        agentDir: '/tmp/.pi',
        models: models as unknown as ConstructorParameters<typeof ModelRegistry>[0],
        settings: SettingsManager.inMemory(),
        runtime,
        preload,
        getModel: () => model,
        getThinkingLevel: () => 'off',
        client: () => undefined,
      },
      asyncContext,
    );
    try {
      await liveHost.load();
      await runtime.prompt('question');
      await runtime.prompt('another question');
      const entries = (await runtime.readEntries()).entries;
      const assistants = entries.filter((entry) => entry.type === 'message' && entry.message.role === 'assistant');
      const result = entries.find((entry) => entry.type === 'message' && entry.message.role === 'toolResult');
      expect(turnEnd).toHaveBeenCalledTimes(3);
      for (const [index, entry] of assistants.entries()) {
        expect(turnEnd.mock.calls[index]?.[0]).toMatchObject({
          messageEntryId: entry.id,
          toolResultEntryIds: index === 0 ? [result?.id] : [],
          outcome: 'completed',
        });
      }
    } finally {
      await liveHost.shutdown();
      await runtime.dispose();
    }
  });

  it('dispatches navigation, session metadata and compaction lifecycle events', async () => {
    const tree = vi.fn();
    const info = vi.fn();
    const failed = vi.fn();
    const compacted = vi.fn();
    const handlers = new Map<string, unknown>([
      ['session_tree', [tree]],
      ['session_info_changed', [info]],
      ['session_compact_failed', [failed]],
      ['session_compact', [compacted]],
    ]);
    const { emit, readEntries, readEntriesFrom } = await loadedHost([], undefined, handlers);
    const user = { role: 'user', content: 'hello', timestamp: CREATED_AT } as const;

    await emit({ type: 'entry_appended', lane: 'main', entry: messageEntry('1', user) });
    await emit({
      type: 'navigation_start',
      lane: 'main',
      runId: 'navigation-1',
      targetId: '1',
      startedAt: CREATED_AT,
    });
    await emit({
      type: 'navigation_end',
      lane: 'main',
      runId: 'navigation-1',
      fromTipId: null,
      tipId: '1',
      endedAt: CREATED_AT,
      status: 'completed',
    });
    await emit({ type: 'value_update', value: 'session_name', name: 'Lifecycle session' });
    await emit({
      type: 'compaction_start',
      lane: 'main',
      runId: 'compact-1',
      reason: 'manual',
      startedAt: CREATED_AT,
    });
    await emit({
      type: 'compaction_end',
      lane: 'main',
      runId: 'compact-1',
      reason: 'manual',
      endedAt: CREATED_AT,
      status: 'aborted',
    });
    const compaction: Extract<Entry, { type: 'compaction' }> = {
      type: 'compaction',
      id: '2',
      parentId: '1',
      seq: 2,
      timestamp: CREATED_AT,
      summary: 'older context',
      retainedTail: [user],
      tokensBefore: 100,
      fromHook: false,
    };
    await emit({ type: 'entry_appended', lane: 'main', entry: compaction });
    await emit({
      type: 'compaction_start',
      lane: 'main',
      runId: 'compact-2',
      reason: 'threshold',
      startedAt: CREATED_AT,
    });
    await emit({
      type: 'compaction_end',
      lane: 'main',
      runId: 'compact-2',
      reason: 'threshold',
      endedAt: CREATED_AT,
      status: 'completed',
      entryId: compaction.id,
    });
    expect(tree).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_tree', newLeafId: '1', oldLeafId: null }),
      expect.objectContaining({ sessionManager: expect.any(SessionManager) }),
    );
    expect(info).toHaveBeenCalledWith({ type: 'session_info_changed', name: 'Lifecycle session' }, expect.anything());
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session_compact_failed',
        reason: 'manual',
        aborted: true,
        willRetry: false,
      }),
      expect.anything(),
    );
    expect(compacted).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session_compact',
        compactionEntry: expect.objectContaining({ id: compaction.id, firstKeptEntryId: '1' }),
        reason: 'threshold',
        willRetry: false,
      }),
      expect.anything(),
    );
    expect(readEntries).not.toHaveBeenCalled();
    expect(readEntriesFrom.mock.calls.filter(([seq]) => seq === 0)).toHaveLength(2); // Load and navigation.
    expect(readEntriesFrom.mock.calls.filter(([seq]) => seq !== 0)).toEqual([[1]]);
  });

  it('preserves one lifecycle and monotonic turn indexes across run suspension', async () => {
    const starts = vi.fn();
    const ends = vi.fn();
    const turns: number[] = [];
    const handlers = new Map<string, unknown>([
      ['agent_start', [starts]],
      ['agent_end', [ends]],
      ['turn_start', [vi.fn((event: { turnIndex: number }) => turns.push(event.turnIndex))]],
    ]);
    const { emit } = await loadedHost([], undefined, handlers);
    const assistant = (text: string): Extract<AgentMessage, { role: 'assistant' }> => ({
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: CREATED_AT,
    });
    const first = assistant('first');
    const second = assistant('second');

    await emit({ type: 'run_start', lane: 'main', runId: 'run-1', startedAt: CREATED_AT });
    await emit({ type: 'turn_start', lane: 'main', runId: 'run-1', turnId: 'turn-1' });
    await emit({ type: 'message_end', lane: 'main', runId: 'run-1', message: first });
    await emit({
      type: 'turn_end',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-1',
      message: first,
      toolResults: [],
    });
    await emit({
      type: 'run_suspend',
      lane: 'main',
      runId: 'run-1',
      reason: 'deferred',
      deferred: { id: 'deferred-1' },
      poll: 1,
    } as HarnessEvent);
    await emit({ type: 'run_resume', lane: 'main', runId: 'run-1' });
    await emit({ type: 'turn_start', lane: 'main', runId: 'run-1', turnId: 'turn-2' });
    await emit({ type: 'message_end', lane: 'main', runId: 'run-1', message: second });
    await emit({
      type: 'turn_end',
      lane: 'main',
      runId: 'run-1',
      turnId: 'turn-2',
      message: second,
      toolResults: [],
    });
    await emit({
      type: 'run_end',
      lane: 'main',
      runId: 'run-1',
      fromTipId: null,
      tipId: null,
      endedAt: CREATED_AT,
      status: 'completed',
    });

    expect(starts).toHaveBeenCalledTimes(1);
    expect(turns).toEqual([0, 1]);
    expect(ends).toHaveBeenCalledTimes(1);
    expect(ends.mock.calls[0]?.[0]).toMatchObject({ type: 'agent_end', messages: [first, second] });
  });

  it('keeps successor runs in one logical loop and resets only after settlement', async () => {
    const starts = vi.fn();
    const ends = vi.fn();
    const settled = vi.fn();
    const turns = vi.fn();
    const turnEnds = vi.fn();
    const { emit } = await loadedHost(
      [],
      undefined,
      new Map<string, unknown>([
        ['agent_start', [starts]],
        ['agent_end', [ends]],
        ['agent_settled', [settled]],
        ['turn_start', [turns]],
        ['turn_end', [turnEnds]],
      ]),
    );
    const messages: AgentMessage[] = [];
    for (let index = 0; index < 3; index += 1) {
      const runId = `run-${index}`;
      const message: Extract<AgentMessage, { role: 'assistant' }> = {
        role: 'assistant',
        content: [{ type: 'text', text: runId }],
        timestamp: CREATED_AT,
        api: 'anthropic-messages',
        provider: 'anthropic',
        model: 'claude',
        stopReason: 'stop',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      messages.push(message);
      await emit({ type: 'run_start', lane: 'main', runId, startedAt: CREATED_AT });
      await emit({ type: 'turn_start', lane: 'main', runId, turnId: runId });
      await emit({ type: 'message_end', lane: 'main', runId, message });
      await emit({
        type: 'entry_appended',
        lane: 'main',
        entry: messageEntry(runId, message, index === 0 ? null : `run-${index - 1}`),
      });
      await emit({ type: 'turn_end', lane: 'main', runId, turnId: runId, message, toolResults: [] });
      await emit({
        type: 'run_end',
        lane: 'main',
        runId,
        fromTipId: null,
        tipId: null,
        endedAt: CREATED_AT,
        status: 'completed',
        successorActive: index < 2,
      });
      expect(starts).toHaveBeenCalledTimes(1);
      expect(ends).toHaveBeenCalledTimes(index < 2 ? 0 : 1);
      expect(settled).toHaveBeenCalledTimes(index < 2 ? 0 : 1);
    }
    expect(turns.mock.calls.map(([event]) => event.turnIndex)).toEqual([0, 1, 2]);
    expect(turnEnds.mock.calls.map(([event]) => event.turnIndex)).toEqual([0, 1, 2]);
    expect(ends.mock.calls[0]?.[0]).toEqual({ type: 'agent_end', messages });

    await emit({ type: 'run_start', lane: 'main', runId: 'fresh', startedAt: CREATED_AT });
    await emit({ type: 'turn_start', lane: 'main', runId: 'fresh', turnId: 'fresh' });
    const fresh: AgentMessage = { role: 'user', content: 'fresh', timestamp: CREATED_AT };
    await emit({ type: 'message_end', lane: 'main', runId: 'fresh', message: fresh });
    await emit({
      type: 'run_end',
      lane: 'main',
      runId: 'fresh',
      fromTipId: null,
      tipId: null,
      endedAt: CREATED_AT,
      status: 'completed',
    });
    expect(starts).toHaveBeenCalledTimes(2);
    expect(turns.mock.calls.map(([event]) => event.turnIndex)).toEqual([0, 1, 2, 0]);
    expect(ends).toHaveBeenCalledTimes(2);
    expect(ends.mock.calls[1]?.[0]).toEqual({ type: 'agent_end', messages: [fresh] });
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it('captures and deduplicates history written by session_start handlers', async () => {
    let manager: SessionManager | undefined;
    const handlers = new Map<string, unknown>([
      [
        'session_start',
        [
          vi.fn((_event: unknown, context: { sessionManager: SessionManager }) => {
            manager = context.sessionManager;
            context.sessionManager.appendCustomEntry('startup', { ready: true });
            context.sessionManager.appendModelChange('anthropic', 'claude');
          }),
        ],
      ],
    ]);

    const { emit, appended } = await loadedHost([], undefined, handlers);
    const user: Extract<AgentMessage, { role: 'user' }> = {
      role: 'user',
      content: 'after startup',
      timestamp: CREATED_AT,
    };
    await emit({
      type: 'entry_appended',
      lane: 'main',
      entry: messageEntry('user-after-startup', user, 'appended-2'),
    });

    expect(appended.map((entry) => entry.customType)).toEqual(['startup', 'pi.model_change']);
    expect(manager?.getEntries().map((entry) => entry.type)).toEqual(['custom', 'model_change', 'message']);
    expect(manager?.getBranch().map((entry) => entry.type)).toEqual(['custom', 'model_change', 'message']);
  });

  it('times out and disables opt-in best-effort Pi handlers, fences late mutations, and sees live handler changes', async () => {
    let releaseSlow!: () => void;
    const slowDone = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowObserver = Object.assign(
      vi.fn(async (_event: unknown, ctx: { abort?: () => void }) => {
        await slowDone;
        ctx.abort?.();
      }),
      { bestEffort: true, bestEffortTimeoutMs: 25 },
    );
    const healthyObserver = vi.fn();
    const handlers = new Map<string, unknown>([['agent_start', [slowObserver, healthyObserver]]]);
    const { emit, host } = await loadedHost([], undefined, handlers);

    await emit({ type: 'run_start', lane: 'main', runId: 'run-1' });
    expect(slowObserver).toHaveBeenCalledTimes(1);
    expect(healthyObserver).toHaveBeenCalledTimes(1);

    // Live post-startup registration and unsubscribe on the same handlers map
    const lateObserver = vi.fn();
    (handlers.get('agent_start') as unknown[]).push(lateObserver);
    await emit({ type: 'run_end', lane: 'main', runId: 'run-1', aborted: false, successorActive: false });
    await emit({ type: 'run_start', lane: 'main', runId: 'run-2' });
    // Timed-out best-effort handler stays disabled; healthy + late handlers run
    expect(slowObserver).toHaveBeenCalledTimes(1);
    expect(healthyObserver).toHaveBeenCalledTimes(2);
    expect(lateObserver).toHaveBeenCalledTimes(1);

    // Unsubscribe lateObserver before next event
    handlers.set('agent_start', [slowObserver, healthyObserver]);
    await emit({ type: 'run_end', lane: 'main', runId: 'run-2', aborted: false, successorActive: false });
    await emit({ type: 'run_start', lane: 'main', runId: 'run-3' });
    expect(lateObserver).toHaveBeenCalledTimes(1);
    expect(healthyObserver).toHaveBeenCalledTimes(3);

    releaseSlow();
    await host.shutdown();
  });
});
