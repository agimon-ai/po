import { PO_CLIENT_METADATA_HEADER, encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type SessionSwitchCoordinator,
  type PoHeadlessSelection,
  type PoHeadlessHook,
  type PoHeadlessCommand,
} from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Logger, Tracer } from 'effect';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import server from '../../generated/server';
import { apiContracts } from '../../src/schemas/apiContracts';
import { PO_MODE_CATALOG_CONTRACT } from '../../src/schemas/mode';
import { defineMode } from '../../src/services/modeDefinition';
import { projectModes } from '../../src/services/projection';
import { restoreModeSelection } from '../../src/services/projection';
import { registerServerModes, serverModes } from '../../src/services/serverRegistration';

async function fixture(entries: unknown[] = [], available = true, settingsSwitch?: SessionSwitchCoordinator) {
  // A tree of one, as hub-less hosts open the session scope.
  const scope = await PoServerScope.open('session');
  let selection: PoHeadlessSelection = { preset: 'test', activeLayers: [], domains: [], state: {} };
  const changes = new Set<() => void | Promise<void>>();
  const commands: PoHeadlessCommand[] = [];
  const hooks: PoHeadlessHook[] = [];
  const appended = vi.fn(async () => undefined);
  const host = {
    get context() {
      return {
        sessionId: 'session',
        selection,
        session: {
          settingsSwitch,
          entries: async () => {
            throw new Error('Mode restore must stream history');
          },
          entriesNewestFirst: () => {
            throw new Error('History read');
          },
          customSnapshot: vi.fn(async (customType: string, validator?: { accepts(data: unknown): boolean }) => ({
            available,
            entry: available
              ? entries.toReversed().find((entry) => {
                  const candidate = entry as Record<string, unknown>;
                  return candidate.customType === customType && (!validator || validator.accepts(candidate.data));
                })
              : undefined,
          })),
          appendCustomEntry: appended,
        },
        client: { notify: vi.fn() },
      };
    },
    assertActive: vi.fn(),
    forOwner: () => host,
    subscribeSelection(listener: () => void | Promise<void>) {
      changes.add(listener);
      return () => {
        changes.delete(listener);
      };
    },
    async changeSelection(change: { key: string; values: string[] }) {
      selection = { ...selection, state: { ...selection.state, [change.key]: change.values } };
      for (const listener of changes) await listener();
    },
    registerCommand(command: PoHeadlessCommand) {
      commands.push(command);
      return {
        dispose() {
          commands.splice(commands.indexOf(command), 1);
        },
      };
    },
    registerActivity(activity: { start(): (() => void) | void }) {
      const stop = activity.start();
      return {
        dispose() {
          stop?.();
        },
      };
    },
    registerHook(hook: PoHeadlessHook) {
      hooks.push(hook);
      return {
        dispose() {
          hooks.splice(hooks.indexOf(hook), 1);
        },
      };
    },
  } as unknown as PoHeadlessHostService;
  await scope.bind(PoHeadlessHost, host);
  const spans: Tracer.Span[] = [];
  const span = vi.fn((options: Parameters<Tracer.Tracer['span']>[0]) => {
    const recorded = Tracer.nativeTracer.span(options);
    spans.push(recorded);
    return recorded;
  });
  const tracer = Tracer.make({ span });
  let api: PoApiHandler | undefined;
  await scope.serve({
    platform: {
      ...createNodePlatform(),
      telemetry: { tracer, logger: Logger.make(() => undefined), endpointSource: 'none', flush: vi.fn() },
    },
    host: {
      scope: 'session',
      mounted: () => [],
      mountedChannels: () => [],
      registerApi(contribution: PoApi) {
        expect(contribution.basePath).toBe('modes');
        api = contribution.start({} as PoApiContext);
        return {
          mounted: true,
          dispose() {
            api?.close();
          },
        };
      },
    } as unknown as PoServerHostService,
  });
  await scope.install([server], {
    onPackageFailed: (failure) => {
      throw new Error(`po-mode did not install: ${failure.reason}`);
    },
  });
  const release = async () => {
    await scope.uninstall([server.name]);
  };
  const catalog = scope.resolve(PO_MODE_CATALOG_CONTRACT);
  if (!catalog) throw new Error('Mode catalog was not published');
  const owner = catalog.registerOwner({
    descriptor: { source: 'test', id: 'trace', label: 'Trace', description: 'Trace mode', order: 1, actions: [] },
    initialState: { activation: 'inactive', condition: 'ready', actions: [] },
    handleAction() {},
  });
  return {
    scope,
    host,
    owner,
    api: api!,
    currentApi: () => api!,
    catalog,
    commands,
    hooks,
    appended,
    span,
    spans,
    changes,
    async close() {
      await release();
      await scope.dispose();
    },
  };
}

// Response bodies hold a generation lease until consumed, including error responses.
async function responseStatus(response: Response) {
  await response.text();
  return response.status;
}

describe('server mode lifecycle', () => {
  it('serves only started headless projections and refreshes on every request', async () => {
    const test = await fixture();
    const request = (path = '/current', method = 'GET') => new Request(`http://localhost${path}`, { method });
    try {
      expect(apiContracts.http[0]).toMatchObject({
        scope: 'session',
        basePath: 'modes',
        path: '/current',
        method: 'GET',
      });
      expect(await responseStatus(await test.api.fetch(request()))).toBe(503);
      expect(await responseStatus(await test.api.fetch(request('/unknown')))).toBe(404);
      expect(await responseStatus(await test.api.fetch(request('/current', 'POST')))).toBe(405);
      const startup = test.hooks.find((hook) => hook.event === 'session_start');
      if (!startup || startup.event !== 'session_start') throw new Error('Missing startup hook');
      await startup.handle({}, test.host.context);
      const read = async () => {
        const response = await test.api.fetch(request());
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(Check(apiContracts.http[0]!.responses['200']!.schema!, body)).toBe(true);
        expect(body).toEqual(projectModes(test.catalog.getSnapshot(), 'headless'));
        return body;
      };
      const before = await read();
      test.owner.publish({ activation: 'active', condition: 'ready', actions: [] });
      expect(await read()).not.toEqual(before);
      const shutdown = test.hooks.find((hook) => hook.event === 'session_shutdown');
      if (!shutdown || shutdown.event !== 'session_shutdown') throw new Error('Missing shutdown hook');
      await shutdown.handle({}, test.host.context);
      expect(await responseStatus(await test.api.fetch(request()))).toBe(503);
    } finally {
      await test.close();
    }
  });

  it('runs a mode action through POST /action and answers with the new projection', async () => {
    const test = await fixture();
    const post = (body: unknown, method: 'POST' | 'PUT' = 'POST', headers: Record<string, string> = {}) =>
      test.api.fetch(new Request('http://localhost/action', { method, headers, body: JSON.stringify(body) }));
    let state: 'inactive' | 'active' = 'inactive';
    let device: string | undefined;
    const called = vi.fn();
    const actions = () => [
      { id: 'activate', enabled: state === 'inactive' },
      { id: 'deactivate', enabled: state === 'active' },
      { id: 'start', enabled: true },
    ];
    const owner = test.catalog.registerOwner({
      descriptor: {
        source: 'test',
        id: 'flip',
        label: 'Flip',
        description: 'Flip mode',
        order: 2,
        actions: [
          { id: 'activate', label: 'On', description: 'On', contexts: ['headless'], parameters: [] },
          { id: 'deactivate', label: 'Off', description: 'Off', contexts: ['headless'], parameters: [] },
          {
            id: 'start',
            label: 'Start',
            description: 'Start',
            contexts: ['headless'],
            parameters: [{ name: 'objective', label: 'Objective', kind: 'string', required: true }],
          },
        ],
      },
      initialState: { activation: 'inactive', condition: 'ready', actions: actions() },
      handleAction(actionId, _arguments, execution) {
        called(execution.mediaRegistration);
        device = execution.clientMetadata?.deviceId;
        state = actionId === 'activate' ? 'active' : 'inactive';
        owner.publish({ activation: state, condition: 'ready', actions: actions() });
      },
    });
    try {
      expect(await responseStatus(await post({ mode: 'flip', action: 'activate' }))).toBe(503);
      const startup = test.hooks.find((hook) => hook.event === 'session_start');
      if (!startup || startup.event !== 'session_start') throw new Error('Missing startup hook');
      await startup.handle({}, test.host.context);
      expect(await responseStatus(await post({ mode: 'flip', action: 'activate' }, 'PUT'))).toBe(405);
      expect(await responseStatus(await post({ mode: 1 }))).toBe(400);
      expect(await responseStatus(await post({ mode: 'missing', action: 'activate' }))).toBe(404);
      expect(await responseStatus(await post({ mode: 'flip', action: 'start' }))).toBe(400);
      const badAction = await post({ mode: 'flip', action: 'private-action-sentinel' });
      expect(badAction.status).toBe(409);
      expect(await badAction.json()).toEqual({ error: "Mode action 'private-action-sentinel' was not found." });
      const metadata = encodePoClientMetadata({
        version: 1,
        deviceId: 'phone-1',
        instanceId: 'tab',
        clientKind: 'web',
        deviceName: 'Phone',
        nameUpdatedAt: 0,
      });
      const registration = {
        verifiedPrincipal: 'principal',
        originHostId: 'host',
        logicalDeviceId: 'phone-1',
        instanceId: 'tab',
        registrationId: 'issued',
        registrationGeneration: 1,
        hubConnectionId: 'hub',
        mediaConnectionId: 'media',
      };
      const response = await test.api.fetch(
        new Request('http://localhost/action', {
          method: 'POST',
          headers: { [PO_CLIENT_METADATA_HEADER]: metadata },
          body: JSON.stringify({ mode: 'flip', action: 'activate', mediaRegistration: { registrationId: 'forged' } }),
        }),
        undefined,
        { resolveMediaRegistration: () => registration },
      );
      expect(called).toHaveBeenCalledWith(registration);
      expect(response.status).toBe(200);
      expect(device).toBe('phone-1');
      const body = (await response.json()) as { modes: { id: string; activation: string }[] };
      expect(Check(apiContracts.http[1]!.responses['200']!.schema!, body)).toBe(true);
      expect(body.modes.find((mode) => mode.id === 'flip')?.activation).toBe('active');
      expect(await responseStatus(await post({ mode: 'flip', action: 'activate' }))).toBe(409);
      vi.mocked(test.host.assertActive).mockImplementationOnce(() => {
        throw new Error('private-defect-sentinel');
      });
      const failed = await post({ mode: 'flip', action: 'deactivate' });
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({ error: 'The mode action could not be completed.' });
      expect(called).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(test.spans.filter(({ name }) => name === 'po_mode.action')).toHaveLength(5));
      const spans = test.spans.filter(({ name }) => name === 'po_mode.action');
      expect(spans.map(({ attributes }) => Object.fromEntries(attributes))).toEqual([
        { outcome: 'failure' },
        { outcome: 'failure' },
        { outcome: 'success' },
        { outcome: 'failure' },
        { outcome: 'failure' },
      ]);
      expect(
        JSON.stringify(
          spans.map(({ name, attributes, status }) => [name, [...attributes], status]),
          (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
        ),
      ).not.toMatch(/private-action-sentinel|private-defect-sentinel|phone-1/);
      test.span.mockClear();
      test.span.mockImplementationOnce(() => {
        throw new Error('tracer unavailable');
      });
      const recovered = await post({ mode: 'flip', action: 'deactivate', mediaRegistration: registration }, 'POST', {
        [PO_CLIENT_METADATA_HEADER]: metadata,
      });
      expect(called).toHaveBeenLastCalledWith(undefined);
      expect(recovered.status).toBe(200);
      const projection = (await recovered.json()) as typeof body;
      expect(projection.modes.find((mode) => mode.id === 'flip')?.activation).toBe('inactive');
      expect(called).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(test.span).toHaveBeenCalledOnce());
    } finally {
      owner.dispose();
      await test.close();
    }
  });
  it('restores feature state, publishes changes, and owns registrations through shutdown', async () => {
    const test = await fixture([{ customType: 'po-modes', data: { modes: [{ id: 'trace', activation: 'active' }] } }]);
    try {
      expect(test.commands.map(({ name }) => name)).toEqual(['mode']);
      expect(test.appended).not.toHaveBeenCalled();
      const startup = test.hooks.find((hook) => hook.event === 'session_start');
      if (!startup || startup.event !== 'session_start') throw new Error('Missing startup hook');
      await startup.handle({}, test.host.context);
      expect(test.host.context.selection.state).toEqual({ mode: ['trace'] });
      expect(test.commands.map(({ name }) => name)).toEqual(['mode']);
      expect(test.appended).toHaveBeenCalledOnce();
      test.owner.publish({ activation: 'active', condition: 'ready', actions: [] });
      await test.owner.flushProjection!();
      expect(test.appended).toHaveBeenCalledTimes(2);
      await test.host.changeSelection({ axis: 'state', key: 'mode', values: [] });
      expect(test.appended).toHaveBeenCalledTimes(2);
      const shutdown = test.hooks.find((hook) => hook.event === 'session_shutdown');
      if (!shutdown || shutdown.event !== 'session_shutdown') throw new Error('Missing shutdown hook');
      await shutdown.handle({}, test.host.context);
      test.owner.publish({ activation: 'inactive', condition: 'ready', actions: [] });
      await expect(test.owner.flushProjection!()).rejects.toThrow('not confirmed');
      await test.host.changeSelection({ axis: 'state', key: 'mode', values: [] });
      expect(test.appended).toHaveBeenCalledTimes(2);
    } finally {
      await test.close();
    }
    expect(test.commands).toEqual([]);
    expect(test.hooks).toEqual([]);
    expect(test.changes.size).toBe(0);
  });

  it('uses the validated snapshot for the newest valid selection', async () => {
    const older = {
      get customType(): string {
        throw new Error('Read past the latest valid selection');
      },
    };
    const test = await fixture([
      older,
      { customType: 'po-modes', data: { modes: [{ id: 'trace', activation: 'active' }] } },
      { customType: 'po-modes', data: { modes: 'malformed' } },
    ]);
    try {
      const startup = test.hooks.find((hook) => hook.event === 'session_start')!;
      await startup.handle({}, test.host.context);
      expect(test.host.context.selection.state).toEqual({ mode: ['trace'] });
    } finally {
      await test.close();
    }
  });

  it.each([true, false])('handles empty reset or unavailable snapshots (available=%s)', async (available) => {
    const test = await fixture([{ customType: 'po-modes', data: { modes: [] } }], available);
    try {
      await test.host.changeSelection({ axis: 'state', key: 'mode', values: ['default'] });
      await test.hooks.find((hook) => hook.event === 'session_start')!.handle({}, test.host.context);
      expect(test.host.context.selection.state?.['mode']).toEqual(available ? [] : ['default']);
    } finally {
      await test.close();
    }
  });

  it('ignores malformed history and takes the latest valid activation projection', () => {
    expect(
      restoreModeSelection([
        null,
        {},
        { customType: 'other', data: {} },
        { customType: 'po-modes', data: { modes: 'bad' } },
      ]),
    ).toBeUndefined();
    expect(
      restoreModeSelection([
        { customType: 'po-modes', data: { modes: [{ id: 'old', activation: 'active' }] } },
        {
          customType: 'po-modes',
          data: {
            modes: [
              null,
              { id: 42, activation: 'active' },
              { id: 'off', activation: 'inactive' },
              { id: 'trace', activation: 'active' },
              { id: 'trace', activation: 'active' },
            ],
          },
        },
      ]),
    ).toEqual(['trace']);
    expect(restoreModeSelection([{ customType: 'po-modes', data: { modes: [] } }])).toEqual([]);
  });
});

function pickCoordinator() {
  const request = vi.fn(async () => ({
    id: 'switch',
    status: 'unchanged' as const,
    disposition: 'unchanged' as const,
    settled: new Promise<never>(() => {}),
  }));
  const service: SessionSwitchCoordinator = {
    ...({} as SessionSwitchCoordinator),
    request,
    routeMode: (facts) => (facts.supported ? (facts.available ? 'invoke' : 'inverse') : 'unavailable'),
    hasActive: () => true,
    isApplying: () => false,
    async withModePick(intent, run) {
      const result = await run();
      intent.onAdmission(await request.mock.results[0]!.value);
      return result;
    },
  };
  return { request, service };
}

it.each([
  [true, 'active'],
  [false, 'context'],
  [false, 'transition'],
] as const)('routes paused removal or admits a disabled inverse (active=%s, change=%s)', async (active, change) => {
  const { request, service } = pickCoordinator();
  const test = await fixture([], true, service);
  const handleAction = vi.fn(async () => {
    await request();
  });
  const owner = test.catalog.registerOwner({
    descriptor: {
      source: 'test',
      id: 'flip',
      label: 'Flip',
      description: 'Flip',
      order: 2,
      actions: [
        {
          id: 'retire',
          transition: 'deactivate',
          label: 'Off',
          description: 'Off',
          contexts: ['headless'],
          parameters: [],
        },
      ],
    },
    initialState: {
      activation: active ? 'active' : 'inactive',
      condition: 'paused',
      actions: [{ id: 'retire', enabled: active }],
    },
    handleAction,
  });
  try {
    const startup = test.hooks.find((hook) => hook.event === 'session_start');
    if (!startup || startup.event !== 'session_start') throw new Error('Missing startup hook');
    await startup.handle({}, test.host.context);
    const response = await test.api.fetch(
      new Request('http://localhost/pick', {
        method: 'POST',
        body: JSON.stringify({ requestId: 'req', mode: 'flip', action: 'deactivate' }),
      }),
    );
    expect(await response.json()).toEqual({ id: 'switch', status: 'unchanged', disposition: 'unchanged' });
    if (active) {
      expect(handleAction).toHaveBeenCalledWith('retire', {}, expect.anything());
      return;
    }
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ ops: { mode: { kind: 'patch', remove: ['flip'] } } }),
    );
    expect(handleAction).not.toHaveBeenCalled();
    const admission = request.mock.calls[0] as unknown as [Parameters<SessionSwitchCoordinator['request']>[0]];
    const live = test.catalog.list().find((item) => item.descriptor.id === 'flip')!;
    if (change === 'context') live.descriptor.actions[0]!.contexts = ['tui'];
    else live.descriptor.actions[0]!.transition = 'activate';
    owner.publishDefinition!(live.descriptor, live.state);
    await expect(admission[0].validate?.()).rejects.toMatchObject({ code: 'MODE_STALE_REGISTRATION' });
    expect(handleAction).not.toHaveBeenCalled();
  } finally {
    owner.dispose();
    await test.close();
  }
});

it('transfers started state and retained live modes without publishing intermediate projections', async () => {
  const { request, service } = pickCoordinator();
  const test = await fixture([], true, service);
  const runtime = { active: false };
  const descriptor = {
    source: 'test',
    id: 'retained',
    label: 'Original',
    description: 'Plan',
    order: 2,
    actions: [
      { id: 'activate', label: 'On', description: 'On', contexts: ['headless' as const], parameters: [] },
      { id: 'retire', label: 'Off', description: 'Off', contexts: ['headless' as const], parameters: [] },
    ],
  };
  const retained = defineMode<typeof runtime>({
    descriptor,
    state: ({ active }) => ({
      activation: active ? 'active' : 'inactive',
      condition: 'ready',
      actions: [
        { id: 'activate', enabled: true },
        { id: 'retire', enabled: false },
      ],
    }),
    handleAction() {},
  }).createOwner(runtime);
  const follower = defineEffectServerPlugin({
    name: 'test-retained',
    session: {
      contributions: {},
      roots: [
        defineRoot(
          Effect.gen(function* () {
            const scope = yield* PO_SERVER_SCOPE_CONTRACT;
            scope.follow(PO_MODE_CATALOG_CONTRACT, (catalog) =>
              registerServerModes(test.host, catalog, [retained], 'test-retained'),
            );
          }),
          { id: 'follower', inject: [PO_SERVER_SCOPE_CONTRACT] },
        ),
      ],
    },
  });
  const injected = defineEffectServerPlugin({
    name: 'test-injected',
    session: {
      contributions: {},
      roots: [
        defineRoot(
          serverModes(
            [
              {
                descriptor: { ...descriptor, id: 'injected' },
                initialState: retained.state(),
                handleAction() {},
              },
            ],
            'test-injected',
          ),
          { id: 'injected', inject: [PoHeadlessHost, PO_MODE_CATALOG_CONTRACT] },
        ),
      ],
    },
  });
  try {
    await test.scope.install([follower, injected]);
    runtime.active = true;
    retained.publishDefinition!({
      ...descriptor,
      label: 'Live',
      actions: [descriptor.actions[0]!, { ...descriptor.actions[1]!, transition: 'deactivate' }],
    });
    const start = test.hooks.find((hook) => hook.event === 'session_start');
    if (!start || start.event !== 'session_start') throw new Error('Missing start');
    await start.handle({}, test.host.context);
    expect(test.catalog.list()).toHaveLength(3);
    test.appended.mockClear();
    const failed = vi.fn();
    const fault = vi.spyOn(test.host, 'registerHook').mockImplementationOnce(() => {
      throw new Error('candidate failure');
    });
    await test.scope.install([{ ...server }], { onPackageFailed: failed });
    fault.mockRestore();
    expect(failed).toHaveBeenCalled();
    expect(test.scope.resolve(PO_MODE_CATALOG_CONTRACT)).toBe(test.catalog);
    const incumbent = await test.api.fetch(new Request('http://localhost/current'));
    expect(incumbent.status).toBe(200);
    await incumbent.text();
    expect(test.appended).not.toHaveBeenCalled();
    await test.scope.install([{ ...server }]);
    await test.scope.install([]);
    const next = test.scope.resolve(PO_MODE_CATALOG_CONTRACT)!;
    expect(next).not.toBe(test.catalog);
    expect(next.list().map((record) => record.descriptor.id)).toEqual(['injected', 'retained']);
    expect(next.list()[1]).toMatchObject({ descriptor: { label: 'Live' }, state: { activation: 'active' } });
    const api = test.currentApi();
    expect(await responseStatus(await api.fetch(new Request('http://localhost/current')))).toBe(200);
    const picked = await api.fetch(
      new Request('http://localhost/pick', {
        method: 'POST',
        body: JSON.stringify({ requestId: 'reloaded', mode: 'retained', action: 'deactivate' }),
      }),
    );
    expect(await picked.json()).toEqual({ id: 'switch', status: 'unchanged', disposition: 'unchanged' });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ ops: { mode: { kind: 'patch', remove: ['retained'] } } }),
    );

    expect(
      await responseStatus(
        await api.fetch(
          new Request('http://localhost/action', {
            method: 'POST',
            body: JSON.stringify({ mode: 'retained', action: 'activate' }),
          }),
        ),
      ),
    ).toBe(200);
    expect(test.appended).toHaveBeenCalledExactlyOnceWith('po-modes', projectModes(next.getSnapshot(), 'headless'));
  } finally {
    await test.scope.uninstall([injected.name, follower.name]);
    await test.close();
  }
});

it('isolates late raw writes from fresh publications after abort', async () => {
  const test = await fixture();
  let resume!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const owner = test.catalog.registerOwner({
    descriptor: {
      source: 'test',
      id: 'paused',
      label: 'Paused',
      description: 'Paused mode',
      order: 1,
      actions: [{ id: 'activate', label: 'On', description: 'On', contexts: ['headless'], parameters: [] }],
    },
    initialState: { activation: 'inactive', condition: 'ready', actions: [{ id: 'activate', enabled: true }] },
    async handleAction() {
      entered();
      await gate;
      owner.publish({ ...owner.getState(), detail: 'late' });
    },
  });
  try {
    const controller = new AbortController();
    const record = test.catalog.list().find((item) => item.descriptor.id === 'paused')!;
    const response = test.catalog.invoke(
      {
        operationId: 'late',
        mode: {
          id: 'paused',
          source: 'test',
          ownerGeneration: record.ownerGeneration,
          registrationId: record.registrationId,
        },
        actionId: 'activate',
        arguments: {},
      },
      'test',
      controller.signal,
    );
    await ready;
    controller.abort();
    await expect(response).rejects.toMatchObject({ code: 'MODE_ACTION_ABORTED' });
    owner.publish({ ...owner.getState(), detail: 'fresh' });
    resume();
    await gate;
    expect(owner.getState().detail).toBe('fresh');
  } finally {
    resume();
    await test.close();
  }
});
