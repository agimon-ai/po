import { PO_BACKGROUND_WORK_CONTRACT, type BackgroundWorkProvider } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT, PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import {
  type FileSystem,
  type PoBrowserService,
  type PoIsolateRequest,
  type PoPlatform,
} from '@agimon-ai/po-core/platform';
import {
  PO_BROWSER_CONTRACT,
  PO_SESSION_FILES_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { subscribeTelemetryRecords } from '@agimon-ai/po-core/telemetry';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Logger, References, Tracer } from 'effect';
import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';

it('registers code-mode tools, holds background ownership and disposes jobs before namespaces', async () => {
  const hostScope = await PoServerScope.open('host');
  const scope = await PoServerScope.open('session', hostScope);
  const execution = {
    sessionId: 'session',
    cwd: '/repo',
    environment: {},
    session: { admitMessage: vi.fn(async () => undefined) },
    selection: { domains: [] },
  } as unknown as PoHeadlessExecutionContext;
  const commands: PoHeadlessCommand[] = [];
  const tools: string[] = [];
  let discover: PoHeadlessTool | undefined;
  let execToolRef: PoHeadlessTool | undefined;
  let provider: BackgroundWorkProvider | undefined;
  let cleanupSawShell = false;
  const activeSources = new Set(['@agimon-ai/po-codemode', 'test', 'editor', 'writer']);
  const backgroundRegistration = {
    provider: 'po-codemode-background',
    generation: 'test',
    update: vi.fn(),
    dispose: vi.fn(),
  };
  await scope.bind(PO_BACKGROUND_WORK_CONTRACT, {
    generation: 'test',
    register(value: BackgroundWorkProvider) {
      provider = value;
      return backgroundRegistration;
    },
    snapshot: () => ({ items: [], errors: [] }),
  });
  const listDir = vi.fn(async () => ({ ok: true, value: [] }));
  const run = vi.fn(
    async (request: PoIsolateRequest) =>
      await new Promise<{ ok: true; value: string }>((resolve) => {
        request.signal.addEventListener('abort', () => resolve({ ok: true, value: 'stopped' }), { once: true });
      }),
  );
  const disposeCommand = vi.fn();
  const disposeResource = vi.fn();
  const registerResource = vi.fn((_resource: PoHeadlessResource) => ({ dispose: disposeResource }));
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  const publish = vi.fn();
  const registerHook = vi.fn((_hook: { event: string; handle: () => Promise<void> }) => registration());
  const refreshToolDescriptions = vi.fn(async () => undefined);
  const host = {
    scope: 'session',
    context: {
      scope: 'session',
      cwd: '/repo',
      onNotice: vi.fn(),
      directEvents: { publish, subscribe: vi.fn(() => () => {}), close: vi.fn() },
    },
    registerApi: vi.fn(registration),
    registerChannel: vi.fn(registration),
    registerMethod: vi.fn(registration),
    mounted: () => [],
    mountedChannels: () => [],
  } as PoServerHostService;
  // The platform publishes po/fs (the env) and po/isolate at the session level, as a hub-less host does.
  const log = vi.fn<(message: unknown, attributes: Record<string, unknown>) => void>();
  const flush = vi.fn(async () => undefined);
  const nodePlatform = createNodePlatform();
  const platform = {
    abiVersion: 1,
    homeDirectory: '/repo',
    asyncContext: nodePlatform.asyncContext,
    path: nodePlatform.path,
    packageResource: nodePackageResource,
    env: () =>
      ({
        listDir,
        readTextFile: async () => ({ ok: true, value: 'return 42' }),
        cleanup: vi.fn(),
      }) as unknown as FileSystem,
    isolate: { abiVersion: 1, liveObjects: true, run },
    telemetry: {
      minimumLogLevel: 'debug',
      logger: Logger.make(({ message, fiber }) => log(message, fiber.getRef(References.CurrentLogAnnotations))),
      tracer: Tracer.nativeTracer,
      endpointSource: 'none',
      flush,
    },
  } as unknown as PoPlatform;
  await scope.serve({ host, platform });
  await scope.bind(PoHeadlessHost, {
    context: execution,
    isSourceActive: (source: string) => activeSources.has(source),
    registerCommand(command: PoHeadlessCommand) {
      commands.push(command);
      return { dispose: disposeCommand };
    },
    registerTool(tool: PoHeadlessTool) {
      tools.push(tool.name);
      if (tool.name === 'discover') discover = tool;
      if (tool.name === 'exec') execToolRef = tool;
      return { dispose: vi.fn() };
    },
    allowsToolCapability: () => true,
    subscribeSelection: () => () => {},
    registerResource,
    registerActivity: registration,
    registerHook,
    registerToolRestriction: registration,
    refreshToolDescriptions,
  } as unknown as PoHeadlessHostService);
  try {
    const failures: string[] = [];
    const installed = await scope.install([serverPlugin], {
      onPackageFailed: (failure) => failures.push(failure.reason),
    });
    expect(failures).toEqual([]);
    expect(installed).toEqual(['@agimon-ai/po-codemode']);
    expect([...tools].sort()).toEqual(['discover', 'exec', 'exec_cancel', 'run_script']);
    expect(
      scope
        .resolve(PO_CODEMODE_CONTRACT)
        ?.list()
        .map((namespace) => namespace.name),
    ).toEqual(['llm', 'shell']);
    expect(refreshToolDescriptions).not.toHaveBeenCalled();
    await registerHook.mock.calls.find(([hook]) => hook.event === 'session_ready')![0].handle();
    expect(refreshToolDescriptions).toHaveBeenCalledOnce();
    refreshToolDescriptions.mockClear();
    const registry = scope.resolve(PO_CODEMODE_CONTRACT)!;
    const contributor = scope.resolve(PO_CODEMODE_FILES_CONTRACT)!.register('test', {
      name: 'read',
      parameters: Type.Object({ path: Type.String() }),
      description: 'read',
      execute: async () => ({ content: [] }),
    });
    expect(registry.list().map((namespace) => namespace.name)).toContain('files');
    expect(execToolRef!.promptSnippet).toContain('files');
    expect(execToolRef!.description).toContain('files:');
    expect(execToolRef!.promptGuidelines).toContain('In exec: files.read.');
    const files = scope.resolve(PO_CODEMODE_FILES_CONTRACT)!;
    const tool = { description: 'file', parameters: Type.Object({}), execute: async () => ({ content: [] }) };
    const editText = 'Use the fresh @file hash and inclusive hashline anchors. Re-read on conflict.';
    const edit = files.register('editor', { ...tool, name: 'edit' }, editText);
    const write = files.register('writer', { ...tool, name: 'write' }, 'Full replacements only.');
    expect(execToolRef!.promptGuidelines).toContain(editText);
    expect(execToolRef!.promptGuidelineContributions).toContainEqual({
      source: 'editor',
      name: 'files.edit',
      text: editText,
    });
    expect(execToolRef!.promptGuidelines).toContain('Full replacements only.');
    write.dispose();
    expect(execToolRef!.promptGuidelines).not.toContain('Full replacements only.');
    edit.dispose();
    expect(execToolRef!.promptGuidelines).toContain('In exec: files.read.');
    expect(registerResource).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'codemode-how-to-files', pinned: true }),
    );
    contributor.dispose();
    expect(execToolRef!.promptSnippet).not.toContain('files');
    expect(registry.list().map((namespace) => namespace.name)).not.toContain('files');
    registry.register('workflow', {
      name: 'workflow',
      summary: 'Workflow admission probe',
      declarations: 'declare const workflow: {};',
      bind: () => ({}),
    });
    expect(registry.list().map((namespace) => namespace.name)).toEqual(['llm', 'shell']);
    expect(refreshToolDescriptions).toHaveBeenCalled();
    // `page` exists only while the host binds a remote browser (PO_CLOUD_WEB on).
    const releaseBrowser = await hostScope.bind(PO_BROWSER_CONTRACT, { abiVersion: 1 } as unknown as PoBrowserService);
    await vi.waitFor(() =>
      expect(registry.list().map((namespace) => namespace.name)).toEqual(['llm', 'shell', 'page']),
    );
    expect(registry.list().find((namespace) => namespace.name === 'page')?.portable).toBe(true);
    await releaseBrowser();
    await vi.waitFor(() => expect(registry.list().map((namespace) => namespace.name)).toEqual(['llm', 'shell']));
    activeSources.add('workflow');
    expect(registry.list().map((namespace) => namespace.name)).toEqual(['llm', 'shell', 'workflow']);
    activeSources.delete('workflow');
    expect(registry.list().map((namespace) => namespace.name)).toEqual(['llm', 'shell']);
    expect(commands.map((command) => command.name)).toEqual(['background-scripts-stop']);
    const discoverScripts = () => discover!.execute('discover', {}, undefined, undefined, execution);
    await discoverScripts();
    const search = () => discover!.execute('discover', { query: 'private-query' }, undefined, undefined, execution);
    const discovered = await search();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(['po_codemode.search'], expect.anything()));
    const searchLog = log.mock.calls.find(([message]) => Array.isArray(message) && message[0] === 'po_codemode.search');
    expect(searchLog?.[1]).toMatchObject({
      'service.name': 'po-codemode',
      'session.id': expect.stringMatching(/^id_[0-9a-f]+$/),
      tool_name: 'discover',
    });
    expect(JSON.stringify(searchLog)).not.toContain('private-query');
    log.mockClear();
    log.mockImplementationOnce(() => {
      throw new Error('logger unavailable');
    });
    expect(await search()).toEqual(discovered);
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(listDir).not.toHaveBeenCalled();
    for (const temporaryDirectory of ['/tmp/session-one', '/tmp/session-two']) {
      const releaseFiles = await scope.bind(PO_SESSION_FILES_CONTRACT, { temporaryDirectory });
      await vi.waitFor(async () => {
        await discoverScripts();
        expect(listDir).toHaveBeenCalledWith(`${temporaryDirectory}/codemode`, expect.anything());
      });
      await releaseFiles();
      listDir.mockClear();
      await discoverScripts();
      expect(listDir).not.toHaveBeenCalled();
    }
    expect(registerResource).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'how-to-codemode', kind: 'skill', pinned: true }),
    );
    const guide = registerResource.mock.calls
      .map(([resource]) => resource)
      .find(({ name }) => name === 'how-to-codemode')!;
    expect(guide.when).toBeUndefined();
    for (const mode of [[], ['help']]) {
      const text = await guide.read({ ...execution, selection: { ...execution.selection, state: { mode } } });
      expect(text).toContain(`description: '${guide.description}'`);
      expect(text).toContain('even when it fails');
      expect(text).toContain('pending overrides');
      expect(text).toContain('Never import to inspect');
      expect(text).toContain('Restricted children');
      expect(text).toContain('Remote MCP callers cannot list or import profile scripts');
    }
    registry.register('test', {
      name: 'probe',
      summary: 'Cleanup order probe',
      declarations: 'declare const probe: {};',
      bind: (run) => {
        run.onDispose(() => {
          cleanupSawShell = registry.list().some((item) => item.name === 'shell');
        });
        return {};
      },
    });
    // Finish only after the mounted tool has returned its ID and released its request lease.
    let finish!: () => void;
    run.mockImplementationOnce(async (request) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      const nested = await request.resolveImport!('/repo/nested.ts');
      return { ok: true, value: JSON.stringify(nested) };
    });
    const launched = await execToolRef!.execute(
      'complete',
      { code: 'complete', background: true },
      undefined,
      undefined,
      execution,
    );
    const { id } = launched.details as { id: string };
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    finish();
    await vi.waitFor(() => expect(provider?.listActiveWork()).toEqual([]));
    expect(execution.session!.admitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'po-codemode-finished',
        details: expect.objectContaining({
          id,
          status: 'completed',
          result: expect.objectContaining({
            content: [expect.objectContaining({ text: expect.stringContaining('return 42') })],
          }),
        }),
      }),
      'steer',
      `po-codemode-finished:session:${id}`,
    );
    expect(execution.session!.admitMessage).toHaveBeenCalledOnce();
    run.mockClear();
    const started = await execToolRef!.execute(
      'background',
      { code: 'waiting', background: true },
      undefined,
      undefined,
      execution,
    );
    expect(started.isError).toBeUndefined();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(provider?.listActiveWork()).toMatchObject([{ sessionId: 'session', status: 'running' }]);
    // The page's Runners group sees the script through the codemode_background snapshot.
    expect(publish).toHaveBeenLastCalledWith('codemode_background', 'session', {
      scripts: [expect.objectContaining({ label: 'waiting', status: 'running', inspectable: true })],
      recent: [expect.objectContaining({ id, outcome: 'completed' })],
    });
    // A main-agent exec past the foreground wait detaches into the same Runners snapshot, and the routed Stop ends it.
    const execTool = tools.includes('exec') ? execToolRef : undefined;
    expect(execTool).toBeDefined();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mainExecution = { ...execution, caller: 'main' } as PoHeadlessExecutionContext;
      const pending = execTool!.execute('detach', { code: 'detaching' }, undefined, undefined, mainExecution);
      await vi.advanceTimersByTimeAsync(30_000);
      const detached = await pending;
      expect(detached.isError).toBeUndefined();
      const last = publish.mock.calls.at(-1)!;
      expect(last[0]).toBe('codemode_background');
      const detachedScript = (last[2] as { scripts: { id: string; label: string; status: string }[] }).scripts.find(
        (script) => script.label === 'detaching',
      );
      expect(detachedScript).toMatchObject({ status: 'running' });
      const notify = vi.fn(async () => undefined);
      await commands[0]!.execute(detachedScript!.id, {
        ...mainExecution,
        client: { notify },
      } as unknown as PoHeadlessExecutionContext);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'info' }));
      await vi.waitFor(() => expect(provider?.listActiveWork()).toHaveLength(1));
      expect(execution.session!.admitMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ details: expect.objectContaining({ id: detachedScript!.id, status: 'stopped' }) }),
        'steer',
        `po-codemode-finished:session:${detachedScript!.id}`,
      );
    } finally {
      vi.useRealTimers();
    }
  } finally {
    refreshToolDescriptions.mockClear();
    publish.mockClear();
    await scope.dispose();
    await hostScope.dispose();
  }
  const readyIndex = registerHook.mock.calls.findIndex(([hook]) => hook.event === 'session_ready');
  expect(registerHook.mock.results[readyIndex]?.value.dispose).toHaveBeenCalledOnce();
  expect(refreshToolDescriptions).not.toHaveBeenCalled();
  expect(disposeResource).toHaveBeenCalledTimes(5);
  expect(cleanupSawShell).toBe(true);
  expect(execution.session!.admitMessage).toHaveBeenCalledTimes(2);
  expect(provider?.listActiveWork()).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
  expect(backgroundRegistration.dispose).toHaveBeenCalledOnce();
  expect(flush).not.toHaveBeenCalled();
});

it('falls back to standalone po-codemode telemetry when no host logger is bound', async () => {
  const hostScope = await PoServerScope.open('host');
  const scope = await PoServerScope.open('session', hostScope);
  const rawSessionId = 'raw-session-no-host-logger';
  const execution = {
    sessionId: rawSessionId,
    cwd: '/repo',
    environment: { PO_LOG_LEVEL: 'debug', AGENT_TELEMETRY_DISABLED: '1', PO_SANDBOX_NO_LOGSINK: '1' },
    session: { admitMessage: vi.fn(async () => undefined) },
    selection: { domains: [] },
  } as unknown as PoHeadlessExecutionContext;
  let discover: PoHeadlessTool | undefined;
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  const host = {
    scope: 'session',
    context: {
      scope: 'session',
      cwd: '/repo',
      onNotice: vi.fn(),
      directEvents: { publish: vi.fn(), subscribe: vi.fn(() => () => {}), close: vi.fn() },
    },
    registerApi: vi.fn(registration),
    registerChannel: vi.fn(registration),
    registerMethod: vi.fn(registration),
    mounted: () => [],
    mountedChannels: () => [],
  } as PoServerHostService;
  const nodePlatform = createNodePlatform();
  const platform = {
    abiVersion: 1,
    homeDirectory: '/repo',
    asyncContext: nodePlatform.asyncContext,
    path: nodePlatform.path,
    packageResource: nodePackageResource,
    env: () => ({ listDir: vi.fn(async () => ({ ok: true, value: [] })), cleanup: vi.fn() }) as unknown as FileSystem,
    isolate: { abiVersion: 1, liveObjects: true, run: vi.fn(async () => ({ ok: true, value: 'ok' })) },
  } as unknown as PoPlatform;
  const records: { event: string; attributes: Record<string, unknown> }[] = [];
  const unsubscribe = subscribeTelemetryRecords((record) => {
    records.push({ event: record.event, attributes: record.attributes });
  });
  await scope.serve({ host, platform });
  await scope.bind(PoHeadlessHost, {
    context: execution,
    isSourceActive: (source: string) => source === '@agimon-ai/po-codemode',
    registerCommand: registration,
    registerTool(tool: PoHeadlessTool) {
      if (tool.name === 'discover') discover = tool;
      return { dispose: vi.fn() };
    },
    allowsToolCapability: () => true,
    subscribeSelection: () => () => {},
    registerResource: registration,
    registerActivity: registration,
    registerHook: registration,
    registerToolRestriction: registration,
    refreshToolDescriptions: vi.fn(async () => undefined),
  } as unknown as PoHeadlessHostService);
  try {
    await scope.install([serverPlugin]);
    await discover!.execute('discover-1', { query: 'private-query-sentinel' }, undefined, undefined, execution);
    await vi.waitFor(() => expect(records.some((record) => record.event === 'po_codemode.search')).toBe(true));
    const searchRecord = records.find((record) => record.event === 'po_codemode.search')!;
    expect(searchRecord.attributes).toMatchObject({
      'session.id': expect.stringMatching(/^id_[0-9a-f]+$/),
      tool_name: 'discover',
    });
    const serialized = JSON.stringify(searchRecord);
    expect(serialized).not.toContain(rawSessionId);
    expect(serialized).not.toContain('private-query-sentinel');
  } finally {
    unsubscribe();
    await scope.dispose();
    await hostScope.dispose();
  }
});
