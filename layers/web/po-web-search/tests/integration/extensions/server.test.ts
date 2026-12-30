import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  PO_WEB_SEARCH_CONTRACT,
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeHost,
} from '@agimon-ai/po-core/serverPlugin';
import {
  CODEX_PROVIDER_ID,
  CodexBackendNotReadyError,
  PO_CODEX_BACKEND_CONTRACT,
  PO_CODEX_CONNECTOR_SCOPES,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
  type CodexBackendError,
  type CodexBackendRequest,
} from '@agimon-ai/po-core/sharedModels';
import { Cause, Effect, Logger, Tracer } from 'effect';
import { Value } from 'typebox/value';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';

const nodeAsyncContext: NonNullable<PoServerScopeHost['platform']['asyncContext']> = {
  bind: (fn) => AsyncLocalStorage.bind(fn),
  create<T>() {
    const storage = new AsyncLocalStorage<T>();
    return { run: <R>(value: T, fn: () => R) => storage.run(value, fn), current: () => storage.getStore() };
  },
};

it('registers the routed web_run tool with a closed schema and executes through the host capability', async () => {
  const span = vi.fn(Tracer.nativeTracer.span);
  const telemetry = {
    tracer: Tracer.make({ span }),
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => undefined,
  };
  const dispose = vi.fn();
  let tool: PoHeadlessTool | undefined;
  const resources: PoHeadlessResource[] = [];
  const restrictions: Array<{ excludedTools?: readonly string[] }> = [];
  // A tree of one, as hub-less hosts open the session scope.
  const packageResource = {
    path: (_moduleUrl: string | URL, file: string) => fileURLToPath(new URL(`../../../${file}`, import.meta.url)),
    read: (_moduleUrl: string | URL, file: string) =>
      readFile(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), 'utf8'),
  };
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_PACKAGE_RESOURCE_CONTRACT, packageResource);
  const scope = await PoServerScope.open('session', hostScope);
  await scope.serve({
    host: { scope: 'session' } as PoServerHostService,
    platform: { asyncContext: nodeAsyncContext, telemetry, packageResource, env: () => ({ cleanup() {} }) } as never,
  });
  const releaseScopes = vi.fn();
  const requestScopes = vi.fn(() => releaseScopes);
  await hostScope.bind(PO_PROVIDER_CAPABILITIES_CONTRACT, {
    requestScopes,
  } as never);
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment: {} },
    registerToolRestriction: (value: { excludedTools?: readonly string[] }) => {
      restrictions.push(value);
      return { dispose };
    },
    registerTool: (value: PoHeadlessTool) => {
      tool = value;
      return { dispose };
    },
    registerResource: (value: PoHeadlessResource) => {
      resources.push(value);
      return { dispose };
    },
  } as unknown as PoHeadlessHostService);
  try {
    await scope.install([serverPlugin]);
    expect(requestScopes).toHaveBeenCalledWith(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, {
      pluginId: '@agimon-ai/po-web-search',
      capability: 'connectors',
    });
    const webSearchBeforeBind = scope.resolve(PO_WEB_SEARCH_CONTRACT);
    expect(webSearchBeforeBind).toBeDefined();
    expect(await Effect.runPromise(webSearchBeforeBind!.available)).toBe(false);
    await expect(
      Effect.runPromise(webSearchBeforeBind!.search({ commands: { search_query: [{ q: 'x' }] }, access: 'cached' })),
    ).rejects.toThrow('Web search is not available on this host.');
    expect(tool?.name).toBe('web_run');
    expect(resources).toEqual([
      expect.objectContaining({
        name: 'codemode-how-to-web-search',
        kind: 'skill',
        path: expect.stringContaining('src/prompts/codemode-how-to-web-search/SKILL.md'),
      }),
    ]);
    expect(await resources[0]!.read!({} as PoHeadlessExecutionContext)).toContain('When to browse');
    if (!tool) throw new Error('web_run tool was not registered');
    expect(Value.Check(tool.parameters, { search_query: [{ q: 'x' }], response_length: 'short' })).toBe(true);
    expect(Value.Check(tool.parameters, { search_query: [{ q: 'x' }], extra: true })).toBe(false);
    expect(Value.Check(tool.parameters, { search_query: Array.from({ length: 5 }, () => ({ q: 'x' })) })).toBe(false);
    expect(Value.Check(tool.parameters, {})).toBe(false);
    const requests: CodexBackendRequest[] = [];
    let failNext: Cause.Cause<CodexBackendError> | undefined;
    await scope.bind(PO_CODEX_BACKEND_CONTRACT, {
      available: Effect.succeed(true),
      request: (req) => {
        if (failNext) {
          const err = failNext;
          failNext = undefined;
          return Effect.failCause(err);
        }
        requests.push(req);
        return Effect.succeed({ status: 200, ok: true, headers: {}, json: { output: 'found' } });
      },
    });
    const webSearchService = scope.resolve(PO_WEB_SEARCH_CONTRACT);
    expect(webSearchService).toBeDefined();
    expect(await Effect.runPromise(webSearchService!.available)).toBe(true);
    expect(
      await Effect.runPromise(
        webSearchService!.search({ commands: { search_query: [{ q: 'via-contract' }] }, access: 'cached' }),
      ),
    ).toEqual({ output: 'found' });
    const execution = {
      environment: {},
      session: {},
    } as unknown as PoHeadlessExecutionContext;
    const result = await tool.execute('call', { search_query: [{ q: 'x' }] }, undefined, undefined, execution);
    expect(result.content).toEqual([{ type: 'text', text: 'found' }]);
    expect(
      span.mock.results
        .filter((result) => result.type === 'return' && result.value.name === 'po_web_search.provider')
        .map((result) => [...result.value.attributes]),
    ).toEqual(Array.from({ length: 2 }, () => []));
    failNext = Cause.fail(new CodexBackendNotReadyError({ message: 'backend boom' }));
    await expect(tool.execute('call', { search_query: [{ q: 'x' }] }, undefined, undefined, execution)).rejects.toThrow(
      'backend boom',
    );
    failNext = Cause.combine(
      Cause.fail(new CodexBackendNotReadyError({ message: 'typed fixture error' })),
      Cause.die(new Error('private fixture defect')),
    );
    await expect(
      tool.execute('call', { search_query: [{ q: 'x' }] }, undefined, undefined, execution),
    ).rejects.toMatchObject({
      message: 'Web search failed.',
    });
    const abortController = new AbortController();
    abortController.abort(new Error('caller cancelled'));
    await expect(
      tool.execute('call', { search_query: [{ q: 'x' }] }, abortController.signal, undefined, execution),
    ).rejects.toThrow('caller cancelled');
    let finishHistory!: () => void;
    const history = new Promise<readonly Record<string, unknown>[]>((resolve) => {
      finishHistory = () => resolve([]);
    });
    const contextMessages = vi.fn(() => history);
    const controller = new AbortController();
    const pending = tool.execute('call', { search_query: [{ q: 'x' }] }, controller.signal, undefined, {
      ...execution,
      model: { provider: 'openai-codex' },
      session: { contextMessages },
    } as unknown as PoHeadlessExecutionContext);
    await vi.waitFor(() => expect(contextMessages).toHaveBeenCalledTimes(1));
    controller.abort(new Error('cancelled during history'));
    await expect(pending).rejects.toThrow('cancelled during history');
    finishHistory();
    await history;
    expect(requests).toHaveLength(2);
    expect(requests[1]?.path).toBe('alpha/search');
    expect(JSON.parse(requests[1]?.body ?? '')).toMatchObject({
      commands: { search_query: [{ q: 'x' }] },
      settings: { external_web_access: false },
    });
    expect(restrictions).toEqual([]);
    const registered: PoCodemodeNamespace[] = [];
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register: (_source: string, namespace: PoCodemodeNamespace) => {
        registered.push(namespace);
        return { dispose };
      },
      list: () => [],
      registerScripts: () => ({ dispose }),
      listScripts: () => [],
      subscribe: () => () => undefined,
    } as unknown as PoCodemodeService);
    await vi.waitFor(() => expect(registered.map(({ name }) => name)).toEqual(['web']));
    expect(restrictions).toEqual([{ excludedTools: ['web_run'] }]);
    await scope.uninstall([serverPlugin.name]);
    expect(await Effect.runPromise(webSearchService!.available)).toBe(false);
    expect(dispose).toHaveBeenCalled();
    expect(releaseScopes).toHaveBeenCalledTimes(1);
  } finally {
    await scope.dispose();
  }
});

it('rolls back codemode registration if registerToolRestriction throws and stops following on unmount', async () => {
  const scope = await PoServerScope.open('session');
  const disposeRegistration = vi.fn();
  const disposeRestriction = vi.fn();
  const register = vi.fn(() => ({ dispose: disposeRegistration }));
  let throwRestriction = true;
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment: {} },
    registerToolRestriction: () => {
      if (throwRestriction) throw new Error('restriction rejected');
      return { dispose: disposeRestriction };
    },
    registerTool: () => ({ dispose() {} }),
    registerResource: () => ({ dispose() {} }),
  } as unknown as PoHeadlessHostService);
  try {
    await scope.install([serverPlugin]);
    const releaseBroken = await scope.bind(PO_CODEMODE_CONTRACT, {
      register,
      list: () => [],
      registerScripts: () => ({ dispose() {} }),
      listScripts: () => [],
      subscribe: () => () => undefined,
    } as unknown as PoCodemodeService);
    expect(register).toHaveBeenCalledTimes(1);
    expect(disposeRegistration).toHaveBeenCalledTimes(1);
    await releaseBroken();

    throwRestriction = false;
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register,
      list: () => [],
      registerScripts: () => ({ dispose() {} }),
      listScripts: () => [],
      subscribe: () => () => undefined,
    } as unknown as PoCodemodeService);
    expect(register).toHaveBeenCalledTimes(2);
    expect(disposeRestriction).not.toHaveBeenCalled();
    await scope.uninstall([serverPlugin.name]);
    expect(disposeRestriction).toHaveBeenCalledTimes(1);
    expect(disposeRegistration).toHaveBeenCalledTimes(2);
  } finally {
    await scope.dispose();
  }
});
