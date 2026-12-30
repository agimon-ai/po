import { Type } from 'typebox';
import { expect, it, vi } from 'vitest';

import type { PoChildSessionRequest } from '../../src/exports/childSession';
import { PoHeadlessHost } from '../../src/exports/headless';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import { composeDirectHarnessRequestOptions } from '../../src/systems/child/adapters/headlessChildTools';
import { makeAsyncContext } from '../../src/systems/main/adapters/asyncContext.edge';
import { HeadlessHost } from '../../src/systems/main/adapters/headlessHost';
import type { HeadlessSessionState } from '../../src/systems/main/adapters/headlessSessionState';
import { createToolSurfaceClosures } from '../../src/systems/main/adapters/headlessSessionTools';
import { headlessPlugin } from '../support/effectPlugin';

it.each(['local', 'deny', 'global', 'main', 'human', 'grant'])(
  'borrows only explicitly authorized Worker write: %s',
  async (policy) => {
    const hostScope = await PoServerScope.open('host');
    bindGenerationContext({ create: makeAsyncContext });
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, { create: makeAsyncContext });
    const root = await PoServerScope.open('session', hostScope);
    try {
      const declaration = {
        packageName: '@test/writer',
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session' as const],
        required: true,
        owners: [{ preset: 'test', layer: 'default' }],
      };
      const state = { options: {}, runtime: { replaceTools: vi.fn() } } as unknown as HeadlessSessionState;
      const host = new HeadlessHost(root, {
        candidates: [declaration],
        selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
        context: (selection) => ({ selection }) as never,
        allowedTools: () => (policy === 'grant' ? ['exec'] : undefined),
        applyTools: createToolSurfaceClosures(state).applyToolSurface,
        applyResources: () => undefined,
        onError: vi.fn(),
      });
      state.headlessHost = host;
      const seen = vi.fn();
      await root.bind(PoHeadlessHost, host);
      await root.install([
        {
          declaration,
          plugin: headlessPlugin(declaration.packageName, (owned) => {
            owned.registerToolRestriction({
              excludedTools: ['write'],
              reason: 'superseded',
              localOnly: policy === 'global' ? undefined : true,
            });
            owned.registerToolRestriction({ when: { state: { mode: 'plan' } }, excludedTools: ['write'] });
            if (policy === 'deny') owned.registerToolRestriction({ excludedTools: ['write'] });
            for (const name of ['write', 'exec', 'discover'])
              owned.registerTool({
                name,
                description: name,
                parameters: Type.Object({}),
                mainAgentOnly: policy === 'main' ? true : undefined,
                approval:
                  policy === 'human'
                    ? { requirement: 'human', describe: () => ({ title: 'Write', summary: 'File' }) }
                    : undefined,
                execute: async (_id, _args, _signal, _update, execution) => {
                  seen(name, execution.caller, execution.callerToolNames);
                  return { content: [] };
                },
              });
          }),
        },
      ]);
      host.setAvailableSources([declaration.packageName]);
      await host.select({});
      const compose = (overrides: Partial<PoChildSessionRequest> = {}, codeMode = false) =>
        composeDirectHarnessRequestOptions(
          { tools: ['write'], cwd: '/workspace', environment: {}, ...overrides } as PoChildSessionRequest,
          undefined,
          true,
          {
            ...(codeMode ? { codeMode: { bounded: true, operations: ['write'] } } : {}),
            tools: state.appliedChildTools,
            bindChild: state.bindChildTools,
            allows: (name) => host.allowsToolCapability(name),
          },
        );
      expect(host.allowsTool('write')).toBe(false);
      if (policy !== 'local') {
        expect(() => compose()).toThrow('unknown direct harness tools: write');
        return;
      }
      expect(compose({ tools: undefined }, true).activeToolNames).toEqual(['exec', 'discover']);
      expect(compose({ excludeTools: ['write'] }).activeToolNames).toEqual([]);
      expect(compose({ capabilityCeiling: { allowedTools: [] } }).activeToolNames).toEqual([]);
      const result = compose();
      expect(result.codeModeOperations).toBeUndefined();
      const inherited = compose({}, true);
      expect(inherited.activeToolNames).toEqual(['exec', 'discover']);
      expect(inherited.codeModeOperations).toEqual(['write']);
      expect(
        compose({ excludeTools: ['exec'], capabilityCeiling: { allowedTools: ['write'], requiredTools: ['write'] } })
          .activeToolNames,
      ).toEqual(['write']);
      expect(() => compose({ excludeTools: ['exec'] }, true)).toThrow('requires exec');
      expect(result.activeToolNames).toEqual(['write']);
      await result.tools![0]!.execute('call', {}, vi.fn(), {} as never, {} as never, {} as never);
      expect(seen).toHaveBeenCalledWith('write', 'child', ['write']);
      await host.changeSelection({ axis: 'state', key: 'mode', values: ['plan'] });
      await expect(
        result.tools![0]!.execute('stale', {}, vi.fn(), {} as never, {} as never, {} as never),
      ).rejects.toThrow('no longer active');
      expect(seen).toHaveBeenCalledTimes(1);
    } finally {
      await root.dispose();
    }
  },
);

it('keeps a running child on the current code-mode generation across a parent graph swap', async () => {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext({ create: makeAsyncContext });
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, { create: makeAsyncContext });
  const root = await PoServerScope.open('session', hostScope);
  const declaration = {
    packageName: '@agimon-ai/po-codemode',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session' as const],
    required: true,
    owners: [{ preset: 'test', layer: 'default' }],
  };
  const seen: string[] = [];
  const install = (version: string, names = ['discover', 'exec']) =>
    root.install([
      {
        declaration: { ...declaration, contentRevision: version },
        plugin: headlessPlugin(declaration.packageName, (owned) => {
          for (const name of names)
            owned.registerTool({
              name,
              description: version,
              parameters: Type.Object({}),
              execute: async (_id, _args, _signal, _update, execution) => {
                seen.push([version, name, execution.caller].join(':'));
                return { content: [] };
              },
            });
        }),
      },
    ]);
  const state = {
    options: {},
    runtime: { replaceTools: vi.fn() },
    toolLine: Promise.resolve(),
  } as unknown as HeadlessSessionState;
  const { applyLatestTools } = createToolSurfaceClosures(state);
  const host = new HeadlessHost(root, {
    candidates: [declaration],
    selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
    context: (selection) => ({ selection }) as never,
    applyTools: (tools) => {
      state.appliedPackageTools = tools;
      return applyLatestTools();
    },
    applyResources: () => undefined,
  });
  state.headlessHost = host;
  try {
    await root.bind(PoHeadlessHost, host);
    await install('first');
    host.setAvailableSources([declaration.packageName]);
    await host.select({});
    const lane = state.bindChildTools!(['read'], {
      restrictedTools: ['read'],
      childCwd: '/workspace',
      childEnvironment: {},
      childAllows: (name) => name === 'read',
    });
    const invoke = (name: string) =>
      lane.find((tool) => tool.name === name)!.execute(name, {}, vi.fn(), {} as never, {} as never, {} as never);
    await invoke('exec');
    let release!: () => void;
    const blocked = new Promise<void>((done) => {
      release = done;
    });
    vi.mocked(state.runtime.replaceTools).mockReturnValueOnce(blocked);
    const swap = install('second');
    try {
      await vi.waitFor(() => expect(state.toolSurfaceReady).toBe(false));
      const pending = Promise.all([invoke('discover'), invoke('exec')]);
      release();
      await pending;
    } finally {
      release();
      await swap;
    }
    await host.settled();
    await invoke('discover');
    await install('removed', ['exec']);
    await host.settled();
    await expect(invoke('exec')).rejects.toThrow('Nothing ran');
    expect(seen).toEqual(['first:exec:child', 'second:discover:child', 'second:exec:child', 'second:discover:child']);
  } finally {
    await root.dispose();
  }
});
