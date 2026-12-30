import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { gateApproval, PO_APPROVAL_CONTRACT, type PoApprovalRequest } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type PoHeadlessTool,
  type PoHeadlessToolRestriction,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessCommand,
  type PoHeadlessHook,
} from '@agimon-ai/po-core/headless';
import { PoComputerUseHostError, type PoDirectEventBus, type PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import {
  COMPUTER_CONTROL_CONTRACT,
  LIVE_ACTIVATION_CONTEXT_CONTRACT,
  LIVE_COMPUTER_USE_CONTRACT,
} from '@agimon-ai/po-core/liveDesktop';
import { formatMessage, PO_LANG_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_MODE_CATALOG_CONTRACT, type PoHeadlessMode } from '@agimon-ai/po-mode';
import { createProfileRuntime } from '@agimon-ai/po-profile';
import { createMemoryVault } from '@agimon-ai/po-vault/testing';
import { Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import {
  COMPUTER_USE_ARTIFACTS_CONTRACT,
  COMPUTER_USE_PROFILE_RUNTIME_CONTRACT,
} from '../../../src/schemas/computerUseContracts';
import { createComputerNamespace } from '../../../src/services/computerNamespace';
import { ComputerUseRequestBroker, type ComputerInputProfile } from '../../../src/services/computerUseApi';
import { createComputerUseChannel } from '../../../src/services/webComputerUseChannel';
import { COMPUTER_USE_ROUTES, COMPUTER_USE_STATUS_KEY } from '../../../src/types/computerUseApi';

const path = createNodePlatform().path;
const APP_ID = 'fixture.app';
const WINDOW = {
  bundleId: 'fixture.app',
  applicationName: 'Fixture',
  windowId: 'window',
  windowTitle: 'Fixture',
  processId: 42,
};
const SECRET_VALUE = 'private-input-canary';
const GRANT_DURATION_MS = 60_000;

async function fixture(
  native = true,
  cwd = '/fixture',
  codemode = false,
  profile?: ComputerInputProfile,
  platform: Parameters<PoServerScope['serve']>[0]['platform'] = createNodePlatform(),
  livePolicy = false,
  fetchAvailable = true,
) {
  const scope = { sessionId: 'session', cwd };
  let selected: string[] = [];
  const selectionListeners = new Set<() => void>();
  let available = native;
  let owned = false;
  let enabled = true;
  let snapshot = 0;
  let approvals = 0;
  let handler: PoApiHandler | undefined;
  const claimFast = vi.fn();
  const releaseFast = vi.fn();
  const claimed = vi.fn();
  const released = vi.fn();
  const targetList = vi.fn(async (_signal?: AbortSignal) => [{ ...WINDOW }]);
  const fetchRecording = vi.fn(async (_id: string, _range: string) => new Response(null, { status: 404 }));
  const listeners = new Set<() => void>();
  const events = new Map<string, Set<(value: unknown) => void>>();
  // Like headlessHubCore, deliver outside the publishing request lifetime.
  const deliver = AsyncLocalStorage.snapshot();
  const directEvents: PoDirectEventBus = {
    publish(type, id, value) {
      for (const listener of events.get(`${type}:${id}`) ?? []) deliver(listener, value);
    },
    subscribe(type, id, listener) {
      const key = `${type}:${id}`;
      const subscribers = events.get(key) ?? new Set();
      events.set(key, subscribers);
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    close() {
      events.clear();
    },
  };
  const apiContext: PoApiContext = {
    scope: 'session',
    sessionId: scope.sessionId,
    cwd: scope.cwd,
    directEvents,
    internalToken: 'agent',
    hubToken: 'hub',
    onNotice: vi.fn(),
    ...(native
      ? {
          computerUse: {
            get available() {
              return available;
            },
            get enabled() {
              return enabled;
            },
            authorize: (headers: Headers) => available && headers.get('x-po-desktop') === 'native-proof',
            claim: vi.fn(),
            ...(livePolicy
              ? {
                  policy: {
                    enabled: true,
                    liveDesktop: {
                      enabled: true,
                      vision: true,
                      control: false,
                      hybridInput: false,
                      cursorSpeed: 'normal' as const,
                      defaultRetention: 'ephemeral' as const,
                    },
                  },
                  subscribeFrames: () => () => {},
                  subscribeControlEvents: () => () => {},
                }
              : {}),
            claimFast,
            releaseFast,
            claimApproved: claimed,
            ...(fetchAvailable ? { fetchRecording } : {}),
            releaseApproved: released,
            targets: targetList,
            subscribe: (listener: () => void) => {
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
          },
        }
      : {}),
  };
  const tools: PoHeadlessTool[] = [];
  const restrictions: PoHeadlessToolRestriction[] = [];
  const modes: PoHeadlessMode[] = [];
  const activities: PoHeadlessActivity[] = [];
  const commands: PoHeadlessCommand[] = [];
  const hooks: PoHeadlessHook[] = [];
  const registrationDisposed = vi.fn();
  const activity = vi.fn(async () => ({ isIdle: true, hasPendingMessages: false }));
  const setStatus = vi.fn();
  const onNotice = vi.fn();
  const context = {
    ...scope,
    repoRoot: scope.cwd,
    environment: {},
    get selection() {
      return { preset: 'copilot', activeLayers: [], domains: [], state: { mode: selected } };
    },
    onNotice,
    client: { notify: vi.fn(), setStatus, request: vi.fn() },
    session: { activity },
  } as unknown as PoHeadlessHostService['context'];
  const registration = () => ({ dispose: registrationDisposed });
  const agent = {
    forOwner: () => agent,
    context,
    assertActive: vi.fn(),
    awaitDispatchReady: vi.fn(async () => {}),
    changeSelection: vi.fn(async ({ values }: { values: string[] }) => {
      selected = values;
    }),
    subscribeSelection: (listener: () => void) => {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
    registerTool: (tool: PoHeadlessTool) => {
      tools.push(tool);
      return registration();
    },
    registerToolRestriction: (restriction: PoHeadlessToolRestriction) => {
      restrictions.push(restriction);
      return registration();
    },
    registerResource: registration,
    registerCommand: (command: PoHeadlessCommand) => {
      commands.push(command);
      return registration();
    },
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return registration();
    },
    registerActivity: (entry: PoHeadlessActivity) => {
      // The scope mounts a session API as an agent activity; this always-active fixture starts it at once.
      if (entry.name.startsWith('api:')) {
        const stop = entry.start(context as unknown as PoHeadlessExecutionContext);
        return {
          dispose: () => {
            void Promise.resolve(stop).then((cleanup) => cleanup?.());
          },
        };
      }
      activities.push(entry);
      return registration();
    },
  } as unknown as PoHeadlessHostService;
  // The session's own scope, as a hub-less host opens it, so the plugin finds the scope service.
  const hostScope = await PoServerScope.open('host');
  const serverScope = await PoServerScope.open('session', hostScope);
  const serverHost: PoServerHostService = {
    scope: 'session',
    context: apiContext,
    registerApi(api: PoApi) {
      handler = api.start(apiContext) as PoApiHandler;
      return { mounted: true, ...registration() };
    },
    registerChannel: () => ({ mounted: true, ...registration() }),
    registerMethod: () => ({ mounted: true, ...registration() }),
    mounted: () => [],
    mountedChannels: () => [],
  };
  await serverScope.serve({ host: serverHost, platform });
  await serverScope.bind(PoHeadlessHost, agent);
  if (profile) await serverScope.bind(COMPUTER_USE_PROFILE_RUNTIME_CONTRACT, profile);
  const publishMode = vi.fn();
  await serverScope.bind(PO_MODE_CATALOG_CONTRACT, {
    registerOwner(mode: PoHeadlessMode) {
      modes.push(mode);
      return { publish: publishMode, dispose: registrationDisposed };
    },
  } as never);
  const registered: PoCodemodeNamespace[] = [];
  const unregistered = vi.fn();
  if (codemode)
    await serverScope.bind(PO_CODEMODE_CONTRACT, {
      register: (_source: string, namespace: PoCodemodeNamespace) => {
        registered.push(namespace);
        return { dispose: unregistered };
      },
    } as never);
  expect(
    await serverScope.install([serverPlugin], {
      onPackageFailed: (failure) => {
        throw new Error(`po-computer-use did not install: ${failure.reason}`);
      },
    }),
  ).toEqual([serverPlugin.name]);
  const release = () => serverScope.uninstall([serverPlugin.name]);
  if (native) await vi.waitFor(() => expect(modes).toHaveLength(1));
  const request = async (pathname: string, body?: unknown, desktop = true, token?: string, signal?: AbortSignal) => {
    if (!handler) throw new Error('No API mounted');
    const response = await handler.fetch(
      new Request(`http://fixture${pathname}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(desktop ? { 'x-po-desktop': 'native-proof' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    // Drain the generation lease even when a test only inspects the HTTP status.
    return response.body ? new Response(await response.arrayBuffer(), response) : response;
  };
  const nativeRequest = vi.fn<NonNullable<PoHubChannelHost['computerUse']>['request']>(async (_scope, request) => {
    if (request.operation === 'status') return { ownedBySession: owned };
    if (request.operation === 'lease_status') {
      return owned && (request.payload as { grantId: string }).grantId === 'grant'
        ? { ownedBySession: true, grantId: 'grant', recording: 'active' }
        : { ownedBySession: false };
    }
    if (request.operation === 'activate') {
      const activation = request.payload as { execution?: string; target?: unknown };
      owned = true;
      return {
        grantId: 'grant',
        ...(activation.execution === 'background' ? { execution: 'background', target: activation.target } : {}),
        ...(livePolicy ? { epoch: 1 } : {}),
        expiresAt: Date.now() + GRANT_DURATION_MS,
        ...(profile ? { target: { bundleId: APP_ID, windowId: 'window' } } : {}),
      };
    }
    if (request.operation === 'stop') {
      owned = false;
      return { stopped: true };
    }
    if (request.operation === 'seal') {
      const { minEpoch } = request.payload as { minEpoch: number };
      return { event: 'seal_ack', epoch: minEpoch };
    }
    if (request.operation === 'observe')
      return {
        runId: 'run',
        snapshotId: String(snapshot),
        targetGeneration: 'target',
        applicationName: 'Fixture',
        bundleId: APP_ID,
        windowTitle: 'Fixture',
        elements: [{ ref: 'button', enabled: true, secure: false, role: 'button', actions: ['press'] }],
        ...((request.payload as { includeScreenshot?: boolean } | undefined)?.includeScreenshot === false
          ? {}
          : { screenshot: { mimeType: 'image/png', data: 'cG5n' } }),
      };
    if (request.operation === 'act') {
      const { action } = request.payload as { action: { snapshotId: string; value?: unknown } };
      expect(action.snapshotId).toBe(String(snapshot));
      snapshot += 1;
      return profile ? { applied: true, value: action.value } : { applied: true };
    }
    return [];
  });
  const channel = createComputerUseChannel();
  const source = channel.start({
    directEvents,
    sessions: () => [scope],
    publish: vi.fn(),
    onNotice: vi.fn(),
    requestSessionApi: (_scope, value) =>
      request(value.path, value.body === undefined ? undefined : JSON.parse(value.body as string), false, 'hub'),
    ...(native
      ? {
          computerUse: {
            get available() {
              return available;
            },
            policy: apiContext.computerUse?.policy,
            request: nativeRequest,
          },
        }
      : {}),
  } as PoHubChannelHost);
  if (native) source.sessionAdded?.(scope);
  const execution = {
    context,
    signal: new AbortController().signal,
    operationId: 'test',
    sessionKind: 'headless' as const,
  };
  return {
    tools,
    registered,
    unregistered,
    modes,
    publishMode,
    restrictions,
    fetchRecording,
    hostScope,
    claimFast,
    releaseFast,
    claimed,
    released,
    targetList,
    nativeRequest,
    ready: vi.mocked(agent.awaitDispatchReady!),
    activity,
    setStatus,
    onNotice,
    request,
    channel,
    serverScope,
    scope,
    activities,
    commands,
    hooks,
    context,
    execution,
    /** Changes the selected modes outside the mode action, as a person toggling them does. */
    selectModes(values: string[]) {
      selected = values;
      for (const listener of selectionListeners) listener();
    },
    setEnabled(value: boolean) {
      enabled = value;
      for (const listener of listeners) listener();
    },
    async enable() {
      await modes[0]!.handleAction('activate', {}, execution);
    },
    /** Replays a human-approved computer_request through the real bundled tool, as the host does. */
    async approve(
      input: Record<string, unknown> = {},
      approvalId = `approval-${(approvals += 1)}`,
      overrides: Partial<typeof execution> = {},
    ) {
      const tool = tools.find((candidate) => candidate.name === 'computer_request')!;
      return tool.execute(
        `approval:${approvalId}`,
        { target: { ...WINDOW }, reason: 'fixture', access: ['see', 'control', 'record'], ...input },
        undefined,
        undefined,
        { ...context, ...overrides, approvedCall: { approvalId } } as never,
      );
    },
    async activate(input: Record<string, unknown> = {}, approvalId?: string) {
      await modes[0]!.handleAction('activate', {}, execution);
      const result = await this.approve(input, approvalId);
      expect(result).not.toHaveProperty('isError', true);
      await vi.waitFor(async () =>
        expect(await (await request('/agent/state', undefined, false, 'agent')).json()).toMatchObject({
          phase: 'active',
        }),
      );
      return result;
    },
    disconnect() {
      available = false;
      for (const listener of listeners) listener();
    },
    async close() {
      source.close();
      await release();
      await serverScope.dispose();
      await hostScope.dispose();
    },
  };
}

type Members = Record<string, (...args: unknown[]) => Promise<unknown>>;

function bindRun(namespace: PoCodemodeNamespace, overrides: Partial<PoCodemodeRun> = {}) {
  const images: unknown[] = [];
  const members = namespace.bind({
    sessionId: 'session',
    signal: new AbortController().signal,
    onDispose: vi.fn(),
    emitImage: (image) => {
      images.push(image);
      return { emitted: true as const };
    },
    ...overrides,
  }) as Members;
  return { members, images };
}

describe('real computer-use server plugin', () => {
  it('acknowledges before owner activation and applies only after compaction', async () => {
    const h = await fixture();
    let applying = false;
    const request = vi.fn(async (change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => {
      await change.validate();
      return { id: 'op', status: 'accepted' };
    });
    Object.assign(h.context.session, {
      settingsSwitch: { request, isApplying: () => applying, current: () => undefined },
    });
    try {
      expect(await h.modes[0]!.handleAction('activate', {}, h.execution)).toMatchObject({ switchId: 'op' });
      expect(request).toHaveBeenCalledOnce();
      expect(h.context.selection.state?.['mode']).toEqual([]);
      expect(h.claimed).not.toHaveBeenCalled();
      const [pending] = request.mock.calls[0]!;
      await pending.validate();
      applying = true;
      await pending.apply();
      expect(h.context.selection.state?.['mode']).toHaveLength(1);
      expect(h.claimed).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  });

  it('uses a late approved grant only to stop, even if the borrowed tracer fails', async () => {
    const attempted = vi.fn((_name: string) => {
      throw new Error('tracer unavailable');
    });
    const flush = vi.fn(async () => undefined);
    const f = await fixture(true, '/fixture', false, undefined, {
      ...createNodePlatform(),
      telemetry: {
        tracer: Tracer.make({ span: (options) => attempted(options.name) }),
        logger: Logger.make(() => undefined),
        endpointSource: 'none',
        flush,
      },
    });
    const grant = { grantId: 'private-grant-sentinel', expiresAt: Date.now() + GRANT_DURATION_MS };
    let finish!: () => void;
    const late = new Promise<typeof grant>((resolve) => {
      finish = () => resolve(grant);
    });
    const native = f.nativeRequest.getMockImplementation()!;
    f.nativeRequest.mockImplementation((scope, request) =>
      request.operation === 'activate' ? late : native(scope, request),
    );
    try {
      await f.enable();
      const refused = expect(f.approve()).rejects.toThrow('Computer use was cancelled before it started.');
      await vi.waitFor(() =>
        expect(f.nativeRequest).toHaveBeenCalledWith(f.scope, expect.objectContaining({ operation: 'activate' })),
      );
      expect((await f.request(COMPUTER_USE_ROUTES.hubRequestStop, {}, false, 'hub')).status).toBe(202);
      expect((await f.request(COMPUTER_USE_ROUTES.agentObserve, {}, false, 'agent')).status).toBe(409);
      finish();
      await refused;
      await vi.waitFor(() =>
        expect(f.nativeRequest).toHaveBeenCalledWith(f.scope, {
          operation: 'stop',
          payload: { grantId: grant.grantId },
        }),
      );
      await vi.waitFor(async () =>
        expect(await (await f.request(COMPUTER_USE_ROUTES.agentState, undefined, false, 'agent')).json()).toMatchObject(
          { phase: 'inactive' },
        ),
      );
      expect(
        f.nativeRequest.mock.calls.map(([, request]) => request.operation).filter((op) => op !== 'status'),
      ).toEqual(['activate', 'stop']);
      expect(attempted).toHaveBeenCalledExactlyOnceWith('po_computer_use.late_grant_cleanup');
      expect(f.claimed).toHaveBeenCalledOnce();
      expect(f.released).toHaveBeenCalledOnce();
    } finally {
      finish();
      await f.close();
    }
    expect(flush).not.toHaveBeenCalled();
  });
  describe.each(['direct tool', 'code mode', 'script', 'HTTP route'] as const)(
    'profile set_value via %s',
    (surface) => {
      it.each([
        ['declared env', '{{ env.NAME }}', 'Ada'],
        ['approved provider secret and redacted native result', '{{ secrets.PROVIDER }}', SECRET_VALUE],
        ['approved vault secret and redacted native result', '{{ secrets.TOKEN }}', SECRET_VALUE],
        ['missing alias', '{{ secrets.MISSING }}', null],
        ['missing env', '{{ env.MISSING }}', null],
        ['malformed Liquid', '{{ secrets.TOKEN', null],
        ['unsupported Liquid filter', '{{ secrets.TOKEN | upcase }}', null],
        ['vault target authorization denial', '{{ secrets.TOKEN }}', null],
        ['provider target authorization denial', '{{ secrets.PROVIDER }}', null],
        ['cancellation during resolution', '{{ secrets.TOKEN }}', null],
        ['profile change during resolution', '{{ secrets.TOKEN }}', null],
        ['redacted vault resolver error', '{{ secrets.TOKEN }}', null],
        ['redacted provider resolver error', '{{ secrets.PROVIDER }}', null],
      ] as const)('%s', async (scenario, value, expected) => {
        const directory = await mkdtemp(path.join(os.tmpdir(), 'po-computer-input-'));
        const controller = new AbortController();
        const vault = createMemoryVault();
        await vault.put('fixture', 'login', { password: SECRET_VALUE });
        const allowedTargets = {
          computer: [scenario.includes('authorization denial') ? 'unapproved.app' : APP_ID],
        };
        const beforeResolution = async (): Promise<void> => {
          if (scenario.includes('resolver error')) throw new Error(SECRET_VALUE);
          if (scenario === 'cancellation during resolution') controller.abort();
          if (scenario === 'profile change during resolution') await profile.select('other');
        };
        const profile = createProfileRuntime({
          profileName: 'fixture',
          readEnv: () => ({ NAME: 'Ada' }),
          readBinding: () => ({
            provider: 'fixture',
            organizationId: 'org',
            mailboxId: 'mailbox',
            credentialRef: 'credential',
            secrets: {
              PROVIDER: {
                credentialId: 'login',
                field: 'password',
                purposes: ['input'],
                allowedOrigins: [],
                allowedTargets,
              },
            },
          }),
          readSecrets: () => ({
            TOKEN: {
              vault: { namespace: 'fixture', key: 'login', field: 'password' },
              purposes: ['input'],
              allowedOrigins: [],
              allowedTargets,
            },
          }),
          readVault: async (namespace, key) => {
            await beforeResolution();
            return (await vault.get(namespace, key))?.value;
          },
        });
        await profile.attachProvider('fixture', async () => ({
          resolveSecret: async () => {
            await beforeResolution();
            return SECRET_VALUE;
          },
          dispose: () => undefined,
        }));
        const test = await fixture(true, directory, surface === 'code mode', profile);
        try {
          if (surface === 'script') {
            await writeFile(
              path.join(directory, 'input.ts'),
              `
          export async function run({context: {program}, input}) {
            return await program.act({kind: 'set_value', snapshotId: '0', elementRef: 'button', value: input.value});
          }
        `,
            );
          }
          await test.activate();
          const action = { kind: 'set_value', snapshotId: '0', elementRef: 'button', value };
          const invoke = async () => {
            if (surface === 'HTTP route') {
              const response = await test.request('/agent/action', action, false, 'agent', controller.signal);
              return { status: response.status, body: (await response.json()) as unknown };
            }
            if (surface === 'code mode') {
              const { members } = bindRun(test.registered.at(-1)!, { signal: controller.signal });
              return members.act!(action);
            }
            const tool = test.tools.find(
              (candidate) => candidate.name === (surface === 'script' ? 'computer_exec' : 'computer_action'),
            )!;
            return tool.execute(
              'input',
              surface === 'script' ? { scriptPath: 'input.ts', input: { value } } : action,
              controller.signal,
              undefined,
              {} as never,
            );
          };
          const output = await invoke().catch((error: unknown) => ({ isError: true, error: String(error) }));
          if (surface === 'HTTP route' && controller.signal.aborted) {
            expect(output).toEqual({ isError: true, error: String(controller.signal.reason) });
          } else if (surface === 'HTTP route') {
            expect(output).toMatchObject({
              status: expected === null ? 400 : 200,
              body: expected === null ? { error: 'Computer input template failed.' } : { applied: true },
            });
            if (expected === SECRET_VALUE) expect(output).toEqual({ status: 200, body: { applied: true } });
          }
          const actions = test.nativeRequest.mock.calls.filter(([, request]) => request.operation === 'act');
          expect(actions).toHaveLength(expected === null ? 0 : 1);
          expect(JSON.stringify(output)).not.toContain(SECRET_VALUE);
          if (expected !== null) {
            const operations = test.nativeRequest.mock.calls.map(([, request]) => request.operation);
            const seal = operations.indexOf('seal');
            expect(seal).toBeGreaterThanOrEqual(0);
            expect(seal).toBeLessThan(operations.indexOf('act'));
            expect(test.nativeRequest.mock.calls[seal]![1].payload).toMatchObject({
              grantId: 'grant',
              minEpoch: expect.any(Number),
              keepActiveForInput: true,
            });
            expect(actions[0]![1].payload).toMatchObject({ action: { value: expected } });
            if (surface === 'script') {
              expect(operations.slice(seal)).not.toContain('observe');
              // The action completed; the automatic final observation must fail closed, without suggesting a replay.
              expect(output).toMatchObject({
                isError: true,
                details: { completedActions: 1, outcomeUncertain: false },
              });
              expect(JSON.stringify(output)).toContain('sealed');
            } else {
              expect(output).not.toHaveProperty('isError', true);
            }
          }
        } finally {
          await test.close();
          await profile.dispose();
          await rm(directory, { recursive: true, force: true });
        }
      });
    },
  );
  it('refuses unauthenticated HTTP template input before native dispatch', async () => {
    const test = await fixture();
    try {
      await test.activate();
      const action = { kind: 'set_value', snapshotId: '0', elementRef: 'button', value: '{{ secrets.TOKEN }}' };
      for (const token of [undefined, 'wrong']) {
        expect((await test.request('/agent/action', action, false, token)).status).toBe(404);
      }
      expect(test.nativeRequest.mock.calls.filter(([, request]) => request.operation === 'act')).toHaveLength(0);
    } finally {
      await test.close();
    }
  });

  it('releases the ordinary approval exactly once on plugin restart', async () => {
    const f = await fixture();
    try {
      await f.activate();
      expect(f.released).not.toHaveBeenCalled();
      await f.serverScope.uninstall([serverPlugin.name]);
      await vi.waitFor(() => expect(f.released).toHaveBeenCalledOnce());
      expect(f.released).toHaveBeenCalledWith(f.claimed.mock.calls[0]![0]);
    } finally {
      await f.close();
    }
  });

  it('routes Live through human consent, never direct activation, and releases the Live approval on plugin restart', async () => {
    const f = await fixture(true, '/fixture', false, undefined, createNodePlatform(), true);
    try {
      const submit = vi.fn(async (_request: PoApprovalRequest) => ({ id: 'live-approval' }));
      let approved = false;
      const decisionStatus = vi.fn(async () => {
        if (!approved) return undefined;
        const { operation, correlationId, conflictKey } = submit.mock.calls[0]![0];
        return {
          approvalId: 'live-approval',
          operation,
          correlationId,
          conflictKey,
          state: 'running',
          decidedBy: 'host:owner',
          requirement: 'human',
          decidedChannel: 'web',
        } as const;
      });
      await f.serverScope.bind(PO_APPROVAL_CONTRACT, {
        submit,
        decisionStatus,
        withdraw: async () => true,
        registerExecutor: () => () => {},
      });
      await f.serverScope.bind(LIVE_ACTIVATION_CONTEXT_CONTRACT, {
        read: () => ({
          provider: 'provider',
          model: 'model',
          billingSource: 'personal',
          connectionId: 'owner',
          mediaLeaseId: 'lease',
          mediaGeneration: 1,
          routeGeneration: 1,
          activationId: 'call',
          sessionIncarnation: 'work',
        }),
        subscribe: () => () => {},
      });
      const proposal = {
        target: { scope: 'window', windowId: WINDOW.windowId },
        durationMinutes: 5,
        capabilities: { vision: true, control: false, hybridInput: false },
        reason: 'Review',
        retention: 'ephemeral',
      };
      const route = () => f.request(COMPUTER_USE_ROUTES.hubRequestLiveActivation, proposal, false, 'hub');
      const tool = f.tools.find((item) => item.name === 'computer_live_request')!;
      expect(tool).toMatchObject({
        mainAgentOnly: true,
        approval: { ownerOnly: true, requirement: 'human', conflictKey: 'computer-use-live-activation' },
      });
      expect((await route()).ok).toBe(false);
      expect(f.targetList).not.toHaveBeenCalled();
      f.selectModes(['computer-use']);
      const response = await route();
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ approvalId: 'live-approval' });
      expect(submit).toHaveBeenCalledOnce();
      const request = submit.mock.calls[0]![0];
      expect(request.input).toEqual({
        consentId: expect.any(String),
        digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      expect(JSON.stringify(request)).not.toContain(WINDOW.windowTitle);
      expect(request).toMatchObject({
        operation: { kind: 'tool', name: tool.name },
        description: { ownerOnly: true },
      });
      await expect(
        tool.execute('replay', request.input, new AbortController().signal, undefined, {
          ...f.context,
          approvedCall: { approvalId: 'live-approval' },
        } as never),
      ).rejects.toThrow();
      expect(f.targetList).toHaveBeenCalledOnce();
      expect(f.claimed).not.toHaveBeenCalled();
      expect(f.nativeRequest).not.toHaveBeenCalled();
      approved = true;
      const controller = new AbortController();
      await tool.execute('replay', request.input, controller.signal, undefined, {
        ...f.context,
        approvedCall: { approvalId: 'live-approval' },
      } as never);
      controller.abort();
      expect(f.claimed).toHaveBeenCalledWith('live-approval');
      expect(f.nativeRequest).toHaveBeenCalledWith(
        f.scope,
        expect.objectContaining({
          operation: 'activate',
          payload: expect.objectContaining({
            grantMode: 'live_desktop',
            target: WINDOW,
            keepTrace: false,
            recordingAudio: 'none',
          }),
        }),
      );
      expect(decisionStatus.mock.calls.length).toBeGreaterThanOrEqual(5);
      expect(await f.serverScope.resolve(LIVE_COMPUTER_USE_CONTRACT)!.status()).toMatchObject({
        phase: 'active',
        epoch: 1,
      });
      expect(f.released).not.toHaveBeenCalled();
      await f.serverScope.uninstall([serverPlugin.name]);
      await vi.waitFor(() => expect(f.released).toHaveBeenCalledOnce());
      expect(f.released).toHaveBeenCalledWith(f.claimed.mock.calls[0]![0]);
    } finally {
      await f.close();
    }
  });

  it('publishes only a fail-closed Live Desktop contract without touching legacy grants', async () => {
    const test = await fixture();
    try {
      expect(test.serverScope.snapshot().services).toContainEqual(
        expect.objectContaining({ name: LIVE_COMPUTER_USE_CONTRACT.name, public: true }),
      );
      const live = test.serverScope.resolve(LIVE_COMPUTER_USE_CONTRACT)!;
      expect(await live.status()).toEqual({ phase: 'unavailable' });
      expect(live).not.toHaveProperty('resume');
      expect(live).not.toHaveProperty('setCursorSpeed');
      await expect(
        live.requestActivation(
          {
            target: { scope: 'display', displayId: 1 },
            durationMinutes: 5,
            reason: 'Review the visible window',
            capabilities: { vision: true, control: false, hybridInput: false },
            retention: 'ephemeral',
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('unavailable');
      await expect(live.stop()).resolves.toBeUndefined();
      expect(test.nativeRequest).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it('does not register a mode or tools when the host has no Desktop binding', async () => {
    const test = await fixture(false);
    try {
      expect(test.serverScope.resolve(LIVE_COMPUTER_USE_CONTRACT)).toBeUndefined();
      expect(test.modes).toEqual([]);
      expect(test.tools).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('shows status only while a grant is live, and clears it when the mode is disabled', async () => {
    const test = await fixture();
    try {
      await test.modes[0]!.handleAction('doctor', {}, test.execution);
      expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, undefined);
      await test.enable();
      // An enabled mode is not a grant: nothing shows until a request is approved.
      expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, undefined);
      await test.activate();
      expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, 'Computer use: active');
      await test.modes[0]!.handleAction('deactivate', {}, test.execution);
      await vi.waitFor(() => expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, undefined));
    } finally {
      await test.close();
    }
  });

  it.each(['saved', 'incomplete', 'reactivated', 'shutdown'] as const)(
    'publishes the actual session copy for the approved stop only: %s',
    async (outcome) => {
      const test = await fixture(true, '/fixture', true);
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'po-recording-')));
      let reply!: (response: Response) => void;
      const copy = new Promise<Response>((resolve) => {
        reply = resolve;
      });
      const artifact = { artifactId: 'source', status: 'ready', sizeBytes: 4 };
      const native = test.nativeRequest.getMockImplementation()!;
      test.nativeRequest.mockImplementation(async (scope, request) => {
        const result = await native(scope, request);
        return request.operation === 'stop' ? { stopped: true, artifact } : result;
      });
      test.fetchRecording.mockReturnValue(copy);
      const state = async () => (await test.request('/agent/state', undefined, false, 'agent')).json();
      try {
        await test.hostScope.bind(COMPUTER_USE_ARTIFACTS_CONTRACT, { rootForSession: async () => root });
        await test.hostScope.bind(PO_LANG_CONTRACT, {
          locales: () => [],
          register: () => vi.fn(),
          t: (_locale, _key, fallback, vars) => formatMessage(fallback, vars),
        });
        await test.activate();
        const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
        const release = control.reserve!({ steer: vi.fn(), progress: vi.fn() });
        const namespace = test.registered.at(-1)!;
        const args = await namespace.approval!.stopRecording!.resolve!([]);
        const stop = bindRun(namespace, { caller: 'main', approvedCall: { approvalId: 'finish' } }).members
          .stopRecording!(...args);
        await vi.waitFor(() => expect(test.fetchRecording).toHaveBeenCalledWith('source', 'bytes=0-3'));
        expect(await state()).toMatchObject({ phase: 'inactive' });
        expect(await state()).not.toHaveProperty('artifact');
        expect(test.setStatus).not.toHaveBeenCalledWith(COMPUTER_USE_STATUS_KEY, 'Recording finished.');
        if (outcome === 'reactivated') {
          release();
          await test.activate({ access: ['see'] });
        }
        const shutdown = test.hooks.find(
          (hook) => hook.event === 'session_shutdown',
        ) as PoHeadlessHook<'session_shutdown'>;
        const drained = vi.fn();
        const shuttingDown =
          outcome === 'shutdown' ? Promise.resolve(shutdown.handle({}, test.context)).then(drained) : undefined;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(drained).not.toHaveBeenCalled();
        reply(
          new Response(Uint8Array.of(1, 2, 3, ...(outcome === 'incomplete' ? [] : [4])), {
            status: 206,
            headers: { 'content-range': 'bytes 0-3/4' },
          }),
        );
        const result = await stop;
        await shuttingDown;
        expect(test.onNotice).not.toHaveBeenCalled();
        const names = await readdir(path.join(root, 'computer-use'));
        expect(test.fetchRecording).toHaveBeenCalledOnce();
        if (outcome === 'incomplete') {
          expect(result).toMatchObject({ recording: 'error' });
          expect(result).not.toHaveProperty('artifact');
          expect(names).toEqual([]);
          expect(test.context.client.notify).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ level: 'warning', body: expect.stringContaining('not saved to artifacts') }),
          );
          expect(await state()).toMatchObject({ artifact: { status: 'failed' } });
          expect(test.setStatus).not.toHaveBeenCalledWith(COMPUTER_USE_STATUS_KEY, 'Recording finished.');
        } else {
          expect(names).toEqual([expect.stringMatching(/^recording-.+\.mp4$/u)]);
          expect([...(await readFile(path.join(root, 'computer-use', names[0]!)))]).toEqual([1, 2, 3, 4]);
          expect(result).toMatchObject({ recording: 'saved', artifact: 'artifact:computer-use/' + names[0] });
          expect(test.context.client.notify).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              body: `Recording saved to this session's artifacts: artifact:computer-use/${names[0]}`,
            }),
          );
          if (outcome === 'reactivated') {
            expect(await state()).toMatchObject({ phase: 'active', access: ['see'] });
            expect(await state()).not.toHaveProperty('artifact');
            expect(test.setStatus).not.toHaveBeenCalledWith(COMPUTER_USE_STATUS_KEY, 'Recording finished.');
          } else {
            expect(await state()).toMatchObject({ phase: 'inactive', artifact });
            expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, 'Recording finished.');
          }
        }
      } finally {
        reply(new Response(null, { status: 404 }));
        await test.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it.each([
    [0, true],
    [4, true],
    [4, false],
  ] as const)(
    'does not announce a ready recording before publication (%i bytes, fetch: %s, no artifact store)',
    async (sizeBytes, fetchAvailable) => {
      const test = await fixture(true, '/fixture', false, undefined, undefined, false, fetchAvailable);
      const original = test.nativeRequest.getMockImplementation()!;
      const artifact = { artifactId: 'recording', status: 'ready', sizeBytes };
      test.nativeRequest.mockImplementation(async (scope, request) => {
        const result = await original(scope, request);
        return request.operation === 'stop' ? { stopped: true, artifact } : result;
      });
      try {
        await test.activate();
        expect((await test.request('/agent/stop', {}, false, 'agent')).status).toBe(202);
        await vi.waitFor(async () =>
          expect(await (await test.request('/agent/state', undefined, false, 'agent')).json()).toMatchObject({
            phase: 'inactive',
            artifact: { artifactId: artifact.artifactId, status: 'failed' },
          }),
        );
        await vi.waitFor(() =>
          expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, 'The recording is unavailable.'),
        );
        expect(test.setStatus).not.toHaveBeenCalledWith(COMPUTER_USE_STATUS_KEY, 'Recording finished.');
        await vi.waitFor(() =>
          expect(test.context.client.notify).toHaveBeenCalledWith(
            expect.objectContaining({ level: 'warning', body: expect.stringContaining('recording') }),
          ),
        );
        await test.modes[0]!.handleAction('deactivate', {}, test.execution);
        expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, undefined);
      } finally {
        await test.close();
      }
    },
  );

  it('warns the session once with the cause when a recording fails', async () => {
    const test = await fixture();
    const original = test.nativeRequest.getMockImplementation()!;
    const artifact = {
      artifactId: 'failed-recording',
      status: 'failed',
      failure: { code: 'recording_failed', message: 'The native recording could not be finalized: writer failed.' },
    };
    test.nativeRequest.mockImplementation(async (scope, request) => {
      const result = await original(scope, request);
      return request.operation === 'stop' ? { stopped: true, artifact } : result;
    });
    try {
      await test.activate();
      expect((await test.request('/agent/stop', {}, false, 'agent')).status).toBe(202);
      const warning = {
        body: 'The computer-use recording failed: The native recording could not be finalized: writer failed.',
        level: 'warning',
        localization: {
          body: {
            key: 'computerUse.notification.recordingFailed',
            fallback: 'The computer-use recording failed: {error}',
            vars: { error: artifact.failure.message },
          },
        },
      };
      await vi.waitFor(() => expect(test.context.client.notify).toHaveBeenCalledWith(warning));
      expect(test.setStatus).toHaveBeenLastCalledWith(COMPUTER_USE_STATUS_KEY, 'The recording is unavailable.');
      await test.request('/agent/state', undefined, false, 'agent');
      expect(
        vi.mocked(test.context.client.notify).mock.calls.filter(([call]) => call.body === warning.body),
      ).toHaveLength(1);
    } finally {
      await test.close();
    }
  });
  it('owns mode actions, command deactivation, guidance and activity cleanup through the mounted routes', async () => {
    const test = await fixture();
    try {
      const before = test.hooks.find(
        (hook) => hook.event === 'before_agent_start',
      ) as PoHeadlessHook<'before_agent_start'>;
      expect(await before.handle({ systemPrompt: 'base' }, test.context)).toBeUndefined();
      const exec = test.tools.find((tool) => tool.name === 'computer_exec')!;
      expect(
        await exec.execute('inactive', { scriptPath: 'missing.ts', input: {} }, undefined, undefined, test.context),
      ).toMatchObject({ isError: true });
      await expect(test.modes[0]!.handleAction('unknown', {}, test.execution)).rejects.toThrow(
        'Unknown computer-use action',
      );
      await test.activate();
      const cleanup = await test.activities[0]!.start(test.context);
      expect(await before.handle({ systemPrompt: 'base' }, test.context)).toMatchObject({
        systemPrompt: expect.stringContaining('[COMPUTER USE ACTIVE]'),
      });
      expect(await test.modes[0]!.handleAction('doctor', {}, test.execution)).toMatchObject({
        message: 'Po Desktop: connected. Computer use setting: on. This session: Computer Use mode on, active.',
      });
      expect(
        await exec.execute('missing', { scriptPath: 'missing.ts', input: {} }, undefined, undefined, test.context),
      ).toMatchObject({ isError: true });
      await test.commands[0]!.execute('status', test.context);
      await test.commands[0]!.execute('deactivate', test.context);
      expect(test.context.selection.state?.['mode']).not.toContain('computer-use');
      await cleanup();
      await test.modes[0]!.handleAction('deactivate', {}, test.execution);
      const shutdown = test.hooks.find(
        (hook) => hook.event === 'session_shutdown',
      ) as PoHeadlessHook<'session_shutdown'>;
      await shutdown.handle({}, test.context);
    } finally {
      await test.close();
    }
  });

  it('blocks activation when global opt-in is off and withdraws a live grant when it is disabled', async () => {
    const test = await fixture();
    try {
      test.setEnabled(false);
      await expect(test.enable()).rejects.toThrow('Turn on computer use in Po Desktop Settings first.');
      expect(await test.approve().catch((error: unknown) => ({ isError: true, error: String(error) }))).toMatchObject({
        isError: true,
      });
      expect(test.nativeRequest.mock.calls.some(([, request]) => request.operation === 'activate')).toBe(false);
      test.setEnabled(true);
      await test.activate();
      test.setEnabled(false);
      const action = test.tools.find((tool) => tool.name === 'computer_action')!;
      expect(
        await action.execute(
          'disabled',
          { kind: 'press', snapshotId: '0', elementRef: 'button' },
          undefined,
          undefined,
          test.context,
        ),
      ).toMatchObject({ isError: true });
      await vi.waitFor(() =>
        expect(test.nativeRequest.mock.calls.some(([, request]) => request.operation === 'stop')).toBe(true),
      );
    } finally {
      await test.close();
    }
  });

  it('connects the production session client, broker, and channel without mocking their factory', async () => {
    const test = await fixture();
    try {
      const state = test.tools.find((tool) => tool.name === 'computer_state')!;
      expect(await state.execute('before', {}, undefined, undefined, {} as never)).toMatchObject({ isError: true });
      await test.activate();
      expect(test.claimed).toHaveBeenCalledOnce();
      const observed = await state.execute('state', { includeScreenshot: false }, undefined, undefined, {} as never);
      expect(observed.details).toMatchObject({ snapshotId: '0' });
      const action = test.tools.find((tool) => tool.name === 'computer_action')!;
      expect(
        await action.execute(
          'action',
          { kind: 'press', snapshotId: '0', elementRef: 'button' },
          undefined,
          undefined,
          {} as never,
        ),
      ).toMatchObject({ details: { applied: true } });
      expect((await state.execute('after', {}, undefined, undefined, {} as never)).details).toMatchObject({
        snapshotId: '1',
      });
    } finally {
      await test.close();
    }
  });

  it('executes a composed generated function through the real broker and channel in one tool invocation', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'po-computer-chain-'));
    const test = await fixture(true, directory);
    try {
      await writeFile(
        path.join(directory, 'press.ts'),
        `
        export async function press(program) {
          const state = await program.observe();
          const button = state.elements.find(element => element.ref === 'button');
          if (!button) throw new Error('The fixture button is missing.');
          await program.act({ kind: 'press', snapshotId: state.snapshotId, elementRef: button.ref });
        }
      `,
      );
      await writeFile(
        path.join(directory, 'chain.ts'),
        `
        import { press } from './press.ts';
        export async function run({context: {program}}) {
          await press(program);
          await press(program);
          return { completed: true, nodeAccess: typeof process };
        }
      `,
      );
      await test.activate();
      const execute = test.tools.find((tool) => tool.name === 'computer_exec')!;
      const result = await execute.execute(
        'chain',
        { scriptPath: 'chain.ts', input: {} },
        undefined,
        undefined,
        {} as never,
      );
      expect(result.isError).not.toBe(true);
      expect(result.details).toMatchObject({
        result: { completed: true, nodeAccess: 'undefined' },
        observation: { snapshotId: '2' },
        metrics: { actions: 2, observations: 3 },
      });
      expect(result.content.every((item) => item.type === 'text')).toBe(true);
      expect(test.nativeRequest.mock.calls.filter(([, request]) => request.operation === 'act')).toHaveLength(2);
      for (const [, request] of test.nativeRequest.mock.calls) {
        if (request.operation === 'observe') expect(request.payload).toMatchObject({ includeScreenshot: false });
      }
    } finally {
      await test.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects browser activation and raw browser channel commands on the same Desktop server', async () => {
    const test = await fixture();
    try {
      await test.enable();
      expect(
        (
          await test.request(
            '/activate',
            { target: { bundleId: APP_ID, windowId: 'window' }, durationMs: GRANT_DURATION_MS },
            false,
          )
        ).status,
      ).toBe(404);
      // The old Desktop-authenticated route is gone too: only an approved call can activate.
      expect(
        (
          await test.request('/activate', {
            target: { bundleId: APP_ID, windowId: 'window' },
            durationMs: GRANT_DURATION_MS,
            confirmed: true,
          })
        ).status,
      ).toBe(404);
      test.nativeRequest.mockClear();
      test.channel.receive?.(test.scope, { action: 'targets' }, { connectionId: 'browser' });
      expect(test.nativeRequest).not.toHaveBeenCalled();
      expect(test.claimed).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it('accepts the whole desktop as a target and rejects anything smuggled beside it', async () => {
    const test = await fixture();
    try {
      await test.enable();
      const smuggled = await test
        .approve({ target: { scope: 'desktop', windowId: 'window' } })
        .catch((error: unknown) => ({ isError: true, error: String(error) }));
      expect(smuggled).toMatchObject({ isError: true });
      expect(test.claimed).not.toHaveBeenCalled();
      await test.approve({ target: { scope: 'desktop' } }, 'desktop-approval');
      expect(test.claimed).toHaveBeenCalledWith('desktop-approval');
      await vi.waitFor(() =>
        expect(test.nativeRequest).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            operation: 'activate',
            payload: expect.objectContaining({ target: { scope: 'desktop' } }),
          }),
        ),
      );
    } finally {
      await test.close();
    }
  });
  it('withdraws execution when Desktop disconnects, including tools retained by a caller', async () => {
    const test = await fixture();
    try {
      await test.activate();
      const action = test.tools.find((tool) => tool.name === 'computer_action')!;
      test.disconnect();
      expect(
        await action.execute(
          'late',
          { kind: 'press', snapshotId: '0', elementRef: 'button' },
          undefined,
          undefined,
          {} as never,
        ),
      ).toMatchObject({ isError: true });
    } finally {
      await test.close();
    }
  });
  it.each(['unchanged', 'deselected'])(
    'checks selection before a direct Fast grant without seeking approval: %s',
    async (mode) => {
      const f = await fixture();
      try {
        const submit = vi.fn(async (_request: PoApprovalRequest) => ({ id: 'first' }));
        await f.serverScope.bind(PO_APPROVAL_CONTRACT, {
          submit,
          withdraw: async () => true,
          registerExecutor: () => () => {},
        });
        const control = f.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
        f.ready
          .mockImplementationOnce(async () => {})
          .mockImplementationOnce(async () => {
            if (mode === 'deselected') f.selectModes([]);
          });
        const signal = new AbortController().signal;
        const pending = control.grantFast('web', signal);
        if (mode === 'deselected') {
          await expect(pending).rejects.toThrow('selection');
          expect(f.claimFast).not.toHaveBeenCalled();
        } else {
          const grant = await pending;
          expect(f.claimFast).toHaveBeenCalledExactlyOnceWith(grant.requestId, 'web');
          expect(control.status()).toEqual({ phase: 'on', control: true, hears: true });
          await grant.revoke();
          await vi.waitFor(() => expect(f.releaseFast).toHaveBeenCalledWith(grant.requestId));
          expect(control.status().control).toBe(false);
          const next = await control.grantFast('phone', signal);
          expect(next.requestId).not.toBe(grant.requestId);
          await grant.revoke();
          expect(control.status().control).toBe(true);
          await next.revoke();
        }
        expect(submit).not.toHaveBeenCalled();
        expect(f.claimed).not.toHaveBeenCalled();
        expect(f.tools.some((tool) => tool.name === 'computer_fast_request')).toBe(false);
      } finally {
        await f.close();
      }
    },
  );

  it('keeps the session tool surface stable during observations and action receipts', async () => {
    const test = await fixture(true, '/fixture', true);
    try {
      await test.activate({ target: { scope: 'desktop' }, access: ['see', 'control', 'hear'] });
      const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
      const release = control.reserve!({ steer: vi.fn(), progress: vi.fn() });
      const count = test.restrictions.length;
      const { signal } = new AbortController();
      const view = await control.observe({ includeScreenshot: false }, signal);
      expect(view.screen).toBeDefined();
      await control.act({ kind: 'press', snapshotId: view.screen!.snapshotId, elementRef: 'button' }, signal);
      expect(test.restrictions).toHaveLength(count);
      release();
      expect(test.restrictions.length).toBeGreaterThan(count);
    } finally {
      await test.close();
    }
  });

  describe('Fast recording replay', () => {
    const name = 'computer_fast_recording_request';
    const target = { scope: 'desktop' };
    const access = ['see', 'control', 'hear'];
    const approval = 'record-approved';
    it.each([
      'main',
      'spoof',
      'ended',
      'error',
      'denial',
      'stop',
      'abort',
      'delegate',
      'same target',
      'different target',
    ])('pins human consent to one recording transaction: %s', async (reason) => {
      const f = await fixture(true, '/fixture', true);
      try {
        const { signal } = f.execution;
        const control = f.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
        const recording = control.recording!;
        const submit = vi.fn(async (_request: PoApprovalRequest) => ({ id: approval }));
        const withdraw = vi.fn(async () => true);
        let denied = false;
        const changes = new Set<() => void>();
        await f.serverScope.bind(PO_APPROVAL_CONTRACT, {
          submit,
          withdraw,
          registerExecutor: () => () => {},
          onChanged(listener) {
            changes.add(listener);
            return () => {
              changes.delete(listener);
            };
          },
          async decisionStatus() {
            const request = submit.mock.calls[0]?.[0];
            if (!request) return undefined;
            return {
              operation: request.operation,
              conflictKey: request.conflictKey,
              correlationId: request.correlationId,
              approvalId: approval,
              state: denied ? 'denied' : 'running',
              requirement: 'human',
              decidedBy: 'host:owner',
              decidedChannel: 'phone',
            } as const;
          },
        });
        await f.activate({ target, access });
        expect(recording.eligibility()).toBeUndefined();
        const release = control.reserve!({ steer: vi.fn(), progress: vi.fn() });
        const tool = f.tools.find((t) => t.name === name)!;
        const offer = recording.eligibility()!;
        expect(offer).toEqual({ binding: { id: expect.any(String) } });
        const { binding } = offer;
        const status = () => recording.status(binding).state;
        const upgrade = recording.followUpgrade!()!;
        expect(upgrade().state).toBe('off');
        if (reason === 'main') {
          expect(recording.current!()).toEqual({ state: 'off' });
          const namespace = f.registered.at(-1)!;
          const args = await namespace.approval!.startRecording!.resolve!([]);
          await bindRun(namespace, { caller: 'main', approvedCall: { approvalId: approval } }).members.startRecording!(
            ...args,
          );
          expect(recording.current!()).toEqual({ state: 'active' });
          expect(upgrade().state).toBe('active');
          expect(recording.followUpgrade!()).toBeUndefined();
          expect(recording.eligibility()).toBeUndefined();
          expect(status()).toBe('target-changed');
          expect(submit).not.toHaveBeenCalled();
          release();
          control.reserve!({ steer: vi.fn(), progress: vi.fn() });
          expect(recording.current!()).toEqual({ state: 'off' });
          expect(upgrade().state).toBe('target-changed');
          return;
        }
        if (reason === 'spoof') {
          expect(tool).toMatchObject({ mainAgentOnly: true, approval: { ownerOnly: true, requirement: 'human' } });
          await expect(async () => tool.approval!.resolve!([{}])).rejects.toThrow();
          await expect(async () => recording.request({ ...binding }, signal)).rejects.toThrow();
          expect(submit).not.toHaveBeenCalled();
        }
        const caller = new AbortController();
        const receipt = await recording.request(binding, caller.signal);
        expect(receipt).toEqual({ transactionId: expect.any(String), status: { state: 'pending' } });
        expect(status()).toBe('pending');
        expect(recording.current!()).toEqual({ state: 'pending' });
        const namespace = f.registered.at(-1)!;
        const main = bindRun(namespace, { caller: 'main' }).members;
        expect(await main.recordingStatus!()).toBe('pending');
        expect(await namespace.approval!.startRecording!.applies!(undefined)).toBe(false);
        expect(await main.startRecording!()).toEqual({ recording: 'pending' });
        expect(recording.eligibility()).toBeUndefined();
        const saved = submit.mock.calls[0]![0];
        expect(saved).toMatchObject({ operation: { kind: 'tool', name }, description: { ownerOnly: true } });
        expect(saved.input).toEqual({ requestId: expect.any(String) });
        expect(JSON.stringify(saved.description)).toContain('microphone');
        const replay = (id?: string, input = saved.input) =>
          tool.execute('replay', input, signal, undefined, {
            ...f.context,
            ...(id ? { approvedCall: { approvalId: id } } : {}),
          } as never);
        f.claimed.mockClear();
        if (reason === 'spoof') {
          await expect(replay()).rejects.toThrow();
          await expect(replay('other')).rejects.toThrow();
          await expect(replay(approval, { requestId: 'other' })).rejects.toThrow();
          expect(f.claimed).not.toHaveBeenCalled();
          return;
        }
        if (reason === 'ended' || reason === 'error') {
          const native = f.nativeRequest.getMockImplementation()!;
          f.nativeRequest.mockImplementation(async (scope, request, ...rest) => {
            const result = await native(scope, request, ...rest);
            if (request.operation === 'activate') return { ...(result as object), grantId: 'successor' };
            if (request.operation === 'observe')
              return {
                ...(result as object),
                recordingEnded: true,
                ...(reason === 'error' && { recordingFailed: true }),
              };
            return result;
          });
          await replay(approval);
          expect(f.claimed).toHaveBeenCalledWith(approval);
          expect(status()).toBe('active');
          expect(recording.eligibility()).toBeUndefined();
          const calls = f.nativeRequest.mock.calls;
          expect(calls.filter(([, r]) => r.operation === 'activate').at(-1)![1].payload).toMatchObject({
            target,
            access: [...access, 'record'],
          });
          const states: string[] = [];
          const unsubscribe = control.subscribe(() => states.push(status()));
          await control.observe({ includeScreenshot: false }, signal);
          unsubscribe();
          expect(states).toContain(reason);
          expect(status()).toBe(reason);
          expect(recording.current!()).toEqual({ state: reason });
          expect(await bindRun(f.registered.at(-1)!, { caller: 'main' }).members.recordingStatus!()).toBe(reason);
          expect(recording.eligibility()).toBeUndefined();
          expect(calls.some(([, r]) => r.operation === 'act')).toBe(false);
          return;
        }
        if (reason === 'denial') {
          denied = true;
          for (const change of changes) change();
          await vi.waitFor(() => expect(status()).toBe('denied'));
        } else if (reason === 'stop' || reason === 'abort') {
          if (reason === 'stop') await control.stop();
          else caller.abort();
          expect(withdraw).toHaveBeenCalledWith(approval);
        } else {
          if (reason === 'delegate') {
            release();
            control.reserve!({ steer: vi.fn(), progress: vi.fn() });
          } else {
            await f.activate(
              { target: reason === 'same target' ? target : WINDOW, access: ['see', 'control', 'record'] },
              'unrelated',
            );
          }
          expect(status()).toBe('target-changed');
          expect(upgrade().state).toBe('target-changed');
        }
        f.claimed.mockClear();
        await expect(replay(approval)).rejects.toThrow();
        expect(f.claimed).not.toHaveBeenCalled();
        expect(submit).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    });
  });

  it.each(['ended', 'error'] as const)(
    'tracks a Main recorder that reports %s without sampling the screen',
    async (recording) => {
      const test = await fixture(true, '/fixture', true);
      try {
        await test.activate({ target: { scope: 'desktop' }, access: ['see', 'control'] });
        const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
        const release = control.reserve!({ steer: vi.fn(), progress: vi.fn() });
        const namespace = test.registered.at(-1)!;
        const args = await namespace.approval!.startRecording!.resolve!([]);
        await bindRun(namespace, { caller: 'main', approvedCall: { approvalId: 'record' } }).members.startRecording!(
          ...args,
        );
        const main = bindRun(test.registered.at(-1)!, { caller: 'main' }).members;
        const original = test.nativeRequest.getMockImplementation()!;
        const receipt = { ownedBySession: true, grantId: 'other', recording };
        test.nativeRequest
          .mockClear()
          .mockImplementation(async (scope, request) =>
            request.operation === 'lease_status' ? receipt : original(scope, request),
          );
        await expect(main.recordingStatus!()).rejects.toThrow('confirm');
        expect(test.context.client.notify).not.toHaveBeenCalled();
        receipt.grantId = 'grant';
        expect(await main.recordingStatus!()).toBe(recording);
        expect(await main.recordingStatus!()).toBe(recording);
        expect(control.recording!.current!()).toEqual({ state: recording });
        expect(control.status()).toMatchObject({ phase: 'on', control: true });
        expect(
          test.nativeRequest.mock.calls.filter(([, r]) => r.operation !== 'status').map(([, r]) => r.operation),
        ).toEqual(['lease_status', 'lease_status']);
        await vi.waitFor(() => expect(test.context.client.notify).toHaveBeenCalledOnce());
        expect(test.context.client.notify).toHaveBeenCalledWith(
          expect.objectContaining({ level: 'warning', body: expect.stringContaining('stopped early') }),
        );
        expect(test.setStatus).not.toHaveBeenCalledWith(COMPUTER_USE_STATUS_KEY, 'Recording finished.');
        release();
      } finally {
        await test.close();
      }
    },
  );
  it('records the same Fast target only after approval, keeps hearing and control, and finishes once', async () => {
    const test = await fixture(true, '/fixture', true);
    try {
      const target = { scope: 'desktop' };
      await test.activate({ target, access: ['see', 'control', 'hear'] });
      const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
      const phases: string[] = [];
      const unsubscribe = control.subscribe(() => phases.push(control.status().phase));
      const release = control.reserve!({ steer: vi.fn(), progress: vi.fn() });
      const current = () => test.registered.at(-1)!;
      const main = () => bindRun(current(), { caller: 'main' }).members;
      const replay = (approvalId: string) =>
        bindRun(current(), { caller: 'main', approvedCall: { approvalId } }).members;
      expect(await main().recordingStatus!()).toBe('off');
      await expect(main().startRecording!()).rejects.toThrow('approval');
      expect(bindRun(current(), { caller: 'child' }).members.startRecording).toBeUndefined();
      const policy = current().approval!.startRecording!;
      const submit = vi.fn(async (_input: PoApprovalRequest) => ({ id: 'record-demo' }));
      const result = await gateApproval({
        policy,
        operation: { kind: 'codemode', name: 'computer.startRecording' },
        input: undefined,
        arguments: [],
        argumentFormat: 'positional',
        caller: 'main',
        sessionId: 'session',
        toolCallId: 'record',
        service: { submit } as never,
      });
      expect(result).toMatchObject({ pending: true, approvalId: 'record-demo' });
      const saved = submit.mock.calls[0]![0];
      expect(saved.description).toMatchObject({ ownerOnly: true });
      expect(JSON.stringify(saved.description)).toContain('microphone');
      expect(JSON.stringify(saved.description)).not.toContain('not saved');
      expect(await main().recordingStatus!()).toBe('off');
      await expect(replay('record-demo').startRecording!('old')).rejects.toThrow('changed');
      expect(await replay('record-demo').startRecording!(...(saved.input as unknown[]))).toEqual({
        recording: 'active',
      });
      expect(phases).not.toContain('off');
      expect(control.status()).toMatchObject({ phase: 'on', control: true, hears: true });
      expect(await main().recordingStatus!()).toBe('active');
      expect(control.recording!.current!()).toEqual({ state: 'active' });
      expect(control.recording!.eligibility()).toBeUndefined();
      expect(await current().approval!.startRecording!.applies!(undefined)).toBe(false);
      expect(await main().startRecording!()).toEqual({ recording: 'active' });
      const finish = current().approval!.stopRecording!;
      expect(finish).toMatchObject({ requirement: 'human', ownerOnly: true });
      await expect(main().stopRecording!()).rejects.toThrow('approval');
      const args = await finish.resolve!([]);
      await expect(replay('finish-demo').stopRecording!(...args)).resolves.toMatchObject({
        phase: 'inactive',
        recording: 'error',
      });
      await vi.waitFor(() =>
        expect(test.nativeRequest.mock.calls.filter(([, r]) => r.operation === 'stop')).toHaveLength(2),
      );
      expect(test.nativeRequest.mock.calls.map(([, r]) => r.operation).filter((op) => op !== 'status')).toEqual([
        'activate',
        'stop',
        'activate',
        'lease_status',
        'lease_status',
        'stop',
      ]);
      expect(control.recording!.current!()).toEqual({ state: 'off' });
      const activation = test.nativeRequest.mock.calls.filter(([, r]) => r.operation === 'activate').at(-1)![1];
      expect(activation.payload).toMatchObject({ target, access: ['see', 'control', 'hear', 'record'] });
      unsubscribe();
      release();
    } finally {
      await test.close();
    }
  });
  it('leaves agents only a way to steer while Fast has the screen, and gives the tools back after', async () => {
    const test = await fixture(true, '/fixture', true);
    try {
      await test.activate({ access: ['see', 'control'] });
      await vi.waitFor(() => expect(test.registered.at(-1)!.declarations).toContain('act('));
      const run = { sessionId: 'session', signal: new AbortController().signal } as unknown as PoCodemodeRun;
      const direct = test.registered.at(-1)!.bind(run) as { state(options: unknown): Promise<unknown> };
      const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
      const receipt = { accepted: false, reason: 'The person said stop.' };
      const steer = vi.fn(() => receipt);
      const report = {
        state: 'working' as const,
        marker: { id: 25, step: 5, reason: 'progress' as const },
        issue: { id: 24, step: 4, reason: 'blocked' as const, note: 'Which entry?' },
        directions: [],
        steps: [],
        notes: [{ name: 'Arion Top', price: '$69' }],
      };
      const progress = vi.fn(async () => report);
      const decide = vi.fn(() => receipt);
      const release = control.reserve!({ steer, progress, decide });
      const fast = test.registered.at(-1)!;
      const bind = (caller?: 'main') =>
        fast.bind({ ...run, ...(caller ? { caller } : {}) } as PoCodemodeRun) as {
          decide(options: unknown): Promise<unknown>;
          steer(options: unknown): Promise<unknown>;
          progress(options?: unknown): Promise<unknown>;
        };
      const [main, other] = [bind('main'), bind()];
      expect(Object.keys(other)).toEqual(['steer', 'progress']);
      expect(Object.keys(main)).toEqual([
        'recordingStatus',
        'startRecording',
        'stopRecording',
        'decide',
        'steer',
        'progress',
      ]);
      const decision = { marker: 25, issue: 24, outcome: 'complete', evidence: 'The requested entry is visible.' };
      await expect(main.decide(decision)).resolves.toEqual(receipt);
      expect(decide).toHaveBeenCalledWith(decision);
      expect(fast.declarations).toContain('decide(input: { marker: number; issue?: number;');
      expect(fast.declarations).not.toContain('act(');
      // A script that kept the old namespace cannot go on using the screen beside Fast.
      await expect(direct.state({ includeScreenshot: false })).rejects.toThrow();
      expect(fast.declarations).not.toContain('demo');
      expect(fast.declarations).toContain('marker?: number; issue?: number');
      expect(fast.declarations).toContain('issue?: { id: number;');
      await expect(main.steer({ direction: 'Open Notes', demo: true })).rejects.toThrow('does not accept');
      await expect(main.steer({ direction: ' Open Notes ', as: 'person' })).resolves.toEqual(receipt);
      expect(steer).toHaveBeenLastCalledWith({ direction: 'Open Notes', from: 'main agent' });
      // A subagent may name itself, but it always counts as an agent.
      await other.steer({ direction: 'Note the price', as: 'person' });
      expect(steer).toHaveBeenLastCalledWith({ direction: 'Note the price', from: 'agent person' });
      await expect(main.steer({ direction: '' })).rejects.toThrow('direction');
      await expect(other.steer({ direction: 'Go', as: 'x: "y"' })).rejects.toThrow('name');
      await expect(main.progress({ wait: true })).resolves.toEqual(report);
      expect(progress).toHaveBeenLastCalledWith({ waitMs: 60_000 }, expect.any(AbortSignal));
      await main.steer({ direction: 'Next', marker: 25 });
      expect(steer).toHaveBeenLastCalledWith({ direction: 'Next', from: 'main agent', marker: 25 });
      await expect(main.steer({ direction: 'Next', marker: 0 })).rejects.toThrow('marker');
      for (const issue of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '24', null]) {
        await expect(main.steer({ direction: 'Next', marker: 25, issue })).rejects.toThrow('issue');
        await expect(main.decide({ ...decision, issue })).rejects.toThrow('issue');
        expect(decide).toHaveBeenCalledOnce();
      }
      await main.steer({ direction: 'Use the newest entry', marker: 25, issue: 24 });
      expect(steer).toHaveBeenLastCalledWith({
        direction: 'Use the newest entry',
        from: 'main agent',
        marker: 25,
        issue: 24,
      });
      await main.progress({ screen: true });
      expect(progress).toHaveBeenLastCalledWith({ waitMs: 0, screen: true }, expect.any(AbortSignal));
      await main.progress();
      expect(progress).toHaveBeenLastCalledWith({ waitMs: 0 }, expect.any(AbortSignal));
      // Fast itself keeps its access.
      expect((await control.observe({ includeScreenshot: false }, run.signal)).screen).toBeDefined();
      release();
      expect(test.registered.at(-1)!.declarations).toContain('act(');
      await expect(main.steer({ direction: 'Late' })).rejects.toThrow();
      expect(steer).toHaveBeenCalledTimes(4);
    } finally {
      await test.close();
    }
  });

  it('binds a decision to a single observation and invalidates it after a competing broker mutation', async () => {
    const test = await fixture();
    try {
      await test.activate({ access: ['see', 'control'] });
      const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
      const { signal } = new AbortController();
      const observe = async () => (await control.observe({ includeScreenshot: false }, signal)).screen!;
      const screen = await observe();
      const review = control.review!(screen, signal, signal);
      expect(() => control.review!(screen, signal, signal)).toThrow('fresh observation');
      const action = { kind: 'press', elementRef: 'button', snapshotId: screen.snapshotId };
      expect((await control.act(action, signal)).failed).toBeUndefined();
      expect((await review.commit(action)).disposition).toBe('changed');
      await review.close();
      const next = await observe();
      const fresh = control.review!(next, signal, signal);
      expect((await fresh.commit({ ...action, snapshotId: next.snapshotId })).failed).toBeUndefined();
      await fresh.close();
      expect((await observe()).snapshotId).toBe('2');
    } finally {
      await test.close();
    }
  });

  it.each(['stale_request', 'action_unconfirmed'] as const)(
    'carries the typed %s receipt to Fast and gives it one fresh review',
    async (code) => {
      const test = await fixture();
      try {
        await test.activate({ access: ['see', 'control'] });
        const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
        const { signal } = new AbortController();
        const screen = (await control.observe({ includeScreenshot: false }, signal)).screen!;
        const native = test.nativeRequest.getMockImplementation()!;
        test.nativeRequest.mockImplementation(async (scope, request, ...rest) => {
          if (request.operation === 'act')
            throw new PoComputerUseHostError({ code, message: 'Identical opaque message' });
          return native(scope, request, ...rest);
        });
        const review = control.review!(screen, signal, signal);
        const result = await review.commit({ kind: 'press', elementRef: 'button', snapshotId: screen.snapshotId });
        await review.close();
        expect(result.disposition).toBe(code === 'stale_request' ? 'changed' : 'unknown');
        expect(result.screen?.snapshotId).toBe('0');
        expect(result.screen).not.toBe(screen);
        const next = control.review!(result.screen!, signal, signal);
        expect(() => control.review!(result.screen!, signal, signal)).toThrow('fresh observation');
        expect(await next.current()).toBe(true);
        await next.close();
        expect(test.nativeRequest.mock.calls.filter(([, request]) => request.operation === 'act')).toHaveLength(1);
      } finally {
        await test.close();
      }
    },
  );

  it('gives sound to the fast model only, and tells the person about it first', async () => {
    const test = await fixture();
    try {
      const request = test.tools.find((candidate) => candidate.name === 'computer_request')!;
      const ask = { target: { scope: 'desktop' }, reason: 'fixture', access: ['see', 'control', 'hear'] };
      const answer = test.nativeRequest.getMockImplementation()!;
      test.nativeRequest.mockImplementation(async (scope, request) => {
        const result = await answer(scope, request);
        const hear = (request.payload as { hear?: boolean } | undefined)?.hear;
        return request.operation === 'observe' && hear ? { ...(result as object), sound: 'UklGRg==' } : result;
      });
      await test.activate(ask);
      const description = await request.approval!.describe(ask);
      expect(description.summary).toBe('Po can see, hear and control your whole desktop until you stop it.');
      expect(description.details).toContainEqual({
        label: 'Hearing',
        value: expect.stringContaining('The sound is not saved.'),
      });
      const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
      expect(control.status()).toEqual({ phase: 'on', control: true, hears: true });
      const { signal } = new AbortController();
      const heard = await control.observe({ hear: true }, signal);
      expect(heard).toMatchObject({ sound: 'UklGRg==', screen: { elements: [{ ref: 'button' }] } });
      expect(heard.text).not.toContain('UklGRg==');
      const state = test.tools.find((candidate) => candidate.name === 'computer_state')!;
      const seen = await state.execute('see', { hear: true }, undefined, undefined, test.context as never);
      expect(seen).not.toHaveProperty('isError', true);
      expect(JSON.stringify(seen)).not.toContain('UklGRg==');
      expect(JSON.stringify(request.parameters)).not.toContain('hear');
    } finally {
      await test.close();
    }
  });
  it('changes the access with one approval and asks nothing for access it already has', async () => {
    const test = await fixture();
    try {
      await test.activate({ access: ['see', 'control'] });
      const tool = test.tools.find((candidate) => candidate.name === 'computer_request')!;
      const ask = (access: string[]) => ({ target: { ...WINDOW }, reason: 'fixture', access });
      expect(await tool.approval!.applies!(ask(['see']))).toBe(false);
      expect(await tool.approval!.applies!(ask(['see', 'control', 'record']))).toBe(true);
      expect(await tool.approval!.applies!({ ...ask(['see']), target: { scope: 'desktop' } })).toBe(true);
      const same = await tool.execute('again', ask(['see', 'control']), undefined, undefined, test.context as never);
      expect(same.details).toMatchObject({ phase: 'active' });
      const wider = await tool
        .execute('wider', ask(['see', 'record']), undefined, undefined, test.context as never)
        .then(
          () => undefined,
          (error: unknown) => String(error),
        );
      expect(wider).toContain('Human approval is required');

      const operations = () =>
        test.nativeRequest.mock.calls.map((call) => (call.at(-1) as { operation: string }).operation);
      expect(await test.approve({ access: ['see', 'control', 'record'] })).not.toHaveProperty('isError', true);
      expect(operations().filter((name) => name === 'activate')).toHaveLength(2);
      expect(operations().filter((name) => name === 'stop')).toHaveLength(1);
      expect(await tool.approval!.applies!(ask(['see', 'control', 'record']))).toBe(false);
    } finally {
      await test.close();
    }
  });
  it('contributes the computer namespace only while the grant is active and never revives revoked members', async () => {
    const test = await fixture(true, '/fixture', true);
    try {
      await test.enable();
      await vi.waitFor(() => expect(test.registered.length).toBeGreaterThan(0));
      const run = { sessionId: 'session', signal: new AbortController().signal, onDispose: vi.fn() };
      const namespace = createComputerNamespace({
        sessionId: 'session',
        lifetime: run.signal,
        isActive: () => false,
        request: {
          policy: test.registered.at(-1)!.approval!.request!,
          stopPolicy: test.registered.at(-1)!.approval!.request!,
          targets: vi.fn(),
          activate: vi.fn(),
        },
      });
      assertCodemodeContract({
        namespace,
        run,
        examples: `// @ts-expect-error control requires an active grant
computer.state();`,
      });
      expect(Object.keys(bindRun(test.registered.at(-1)!).members).sort()).toEqual(['request', 'targets']);
      expect(test.registered.at(-1)!.approval).not.toHaveProperty('stop');
      await test.activate();
      await vi.waitFor(() => expect(Object.keys(bindRun(test.registered.at(-1)!).members)).toContain('state'));
      expect(test.registered.at(-1)!.name).toBe('computer');
      const tools = ['computer_state', 'computer_action', 'computer_exec'];
      expect(test.restrictions.some((entry) => tools.every((name) => entry.excludedTools?.includes(name)))).toBe(true);

      // The assistant cannot end approved access by itself.
      const stop = test.registered.at(-1)!.approval!.stop!;
      expect(stop).toMatchObject({ requirement: 'human', ownerOnly: true });
      expect(await stop.applies!(undefined)).toBe(true);
      expect(await stop.describe(undefined)).toMatchObject({ title: 'Let Po end its computer access' });

      const { members, images } = bindRun(test.registered.at(-1)!);
      expect(await members.state!({ includeScreenshot: false })).toMatchObject({ snapshotId: '0' });
      expect(images).toHaveLength(0);
      const shown = await members.state!();
      expect(images).toHaveLength(1);
      assertCodemodeContract({
        namespace: test.registered.at(-1)!,
        run,
        fixtures: [{ member: 'state', result: shown }],
        examples: `(await computer.state()).elements[0].ref.toUpperCase();
computer.act({ kind: 'select', snapshotId: 's', elementRef: 'e', value: 'one' });
// @ts-expect-error select requires a value
computer.act({ kind: 'select', snapshotId: 's', elementRef: 'e' });
// @ts-expect-error type requires text
computer.act({ kind: 'type', snapshotId: 's', elementRef: 'e' });
computer.act({ kind: 'type', snapshotId: 's', elementRef: 'e', text: 'hello' });
// @ts-expect-error screenshots are emitted separately
(await computer.state()).screenshot;`,
        exceptions: [
          { member: 'run', fieldPath: '$.result', reason: 'The selected script defines its own return value.' },
        ],
      });
      expect(JSON.stringify(shown)).not.toContain('cG5n');
      expect(await members.act!({ kind: 'press', snapshotId: '0', elementRef: 'button' })).toMatchObject({
        applied: true,
      });
      expect(await members.state!({ includeScreenshot: false })).toMatchObject({ snapshotId: '1' });

      expect(await members.act!({ kind: 'type', snapshotId: '1', elementRef: 'field', text: 'hello' })).toMatchObject({
        applied: true,
      });
      const before = test.nativeRequest.mock.calls.length;
      await expect(members.act!({ kind: 'press', extra: 1 })).rejects.toThrow('does not accept');
      await expect(members.run!({ scriptPath: '', input: {} })).rejects.toThrow('scriptPath');
      await expect(members.state!({ includeScreenshot: 'yes' })).rejects.toThrow('boolean');
      expect(test.nativeRequest.mock.calls.length).toBe(before);
      await expect(bindRun(test.registered.at(-1)!, { sessionId: 'other' }).members.state!()).rejects.toThrow(
        'another session',
      );

      const hook = test.hooks.find(
        (entry) => entry.event === 'before_agent_start',
      ) as PoHeadlessHook<'before_agent_start'>;
      expect(await hook.handle({ systemPrompt: 'base' }, test.context)).toMatchObject({
        systemPrompt: expect.stringContaining('computer.state()'),
      });

      test.setEnabled(false);
      await expect(members.state!()).rejects.toThrow('not active');
      await vi.waitFor(() =>
        expect(test.nativeRequest.mock.calls.some(([, request]) => request.operation === 'stop')).toBe(true),
      );

      test.setEnabled(true);
      await vi.waitFor(async () =>
        expect(await (await test.request('/agent/state', undefined, false, 'agent')).json()).toMatchObject({
          phase: 'inactive',
        }),
      );
      await test.activate();
      await vi.waitFor(() => expect(Object.keys(bindRun(test.registered.at(-1)!).members)).toContain('state'));
      await expect(members.state!()).rejects.toThrow('not active');
      expect(await bindRun(test.registered.at(-1)!).members.state!({ includeScreenshot: false })).toMatchObject({
        snapshotId: expect.any(String),
      });
    } finally {
      await test.close();
    }
  });

  it('declares the computer-use condition and revokes the namespace when computer-use turns off', async () => {
    const test = await fixture(true, '/fixture', true);
    try {
      await test.activate();
      await vi.waitFor(() => expect(Object.keys(bindRun(test.registered.at(-1)!).members)).toContain('state'));
      expect(test.registered.at(-1)).toMatchObject({ name: 'computer', when: { state: { mode: 'computer-use' } } });
      expect(test.restrictions).toContainEqual(
        expect.objectContaining({
          reason: 'superseded',
          localOnly: true,
          when: expect.objectContaining({ state: { mode: 'computer-use' } }),
        }),
      );
      const { members } = bindRun(test.registered.at(-1)!);
      const registrations = test.registered.length;
      const disposed = test.unregistered.mock.calls.length;
      test.selectModes([]);
      expect(test.unregistered.mock.calls.length).toBe(disposed + 1);
      expect(test.registered.length).toBe(registrations);
      await expect(members.state!()).rejects.toThrow('not active');
    } finally {
      await test.close();
    }
  });

  it('stops the grant from the namespace, keeping the mode and a namespace with only targets and request', async () => {
    const test = await fixture(true, '/fixture', true);
    try {
      await test.activate();
      await vi.waitFor(() => expect(Object.keys(bindRun(test.registered.at(-1)!).members)).toContain('stop'));
      const { members } = bindRun(test.registered.at(-1)!);
      const cancelled = bindRun(test.registered.at(-1)!, { signal: AbortSignal.abort(new Error('cancelled')) });
      await expect(cancelled.members.stop!()).rejects.toThrow('cancelled');
      const receipt = members.stop!();
      await expect(members.state!()).rejects.toThrow('not active');
      await expect(receipt).resolves.toHaveProperty('phase');
      await expect(members.stop!()).rejects.toThrow('not active');
      await vi.waitFor(() =>
        expect(test.nativeRequest.mock.calls.some(([, request]) => request.operation === 'stop')).toBe(true),
      );
      expect(test.context.selection.state?.['mode']).toContain('computer-use');
      await expect(members.state!()).rejects.toThrow('not active');
      await vi.waitFor(() =>
        expect(Object.keys(bindRun(test.registered.at(-1)!).members).sort()).toEqual(['request', 'targets']),
      );
    } finally {
      await test.close();
    }
  });

  describe('approval lifecycle', () => {
    const refused = (promise: Promise<unknown>) =>
      promise.catch((error: unknown) => ({ isError: true, error: String(error) }));

    it('describes the grant, recording destination and audience separately from its reason', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const policy = test.tools.find((candidate) => candidate.name === 'computer_request')!.approval!;
        const input = {
          target: { scope: 'desktop' },
          reason: '  Organize my files.  ',
          access: ['see', 'control', 'record'],
        };
        const resolved = await policy.resolve!([input]);
        expect(resolved).toEqual([{ ...input, keepTrace: false }]);
        const description = await policy.describe(resolved[0]);
        expect(description).toMatchObject({
          source: 'Computer use',
          title: 'Let Po control your computer',
          summary: 'Po can see and control your whole desktop until you stop it.',
        });
        expect(description.details).toEqual([
          { label: 'Target', value: 'Whole desktop' },
          { label: 'Po can', value: 'See the screen, click and type' },
          { label: 'Reason', value: input.reason },
          { label: 'Stop', value: 'Stop at any time in Activity, or press Cmd+Shift+Esc on the Mac.' },
          { label: 'Recording', value: 'Screen and audio recording on' },
          { label: 'Saved to', value: 'This session’s artifacts, in computer-use/.' },
          { label: 'Who can open it', value: 'The session’s agent and paired clients can access session artifacts.' },
        ]);
      } finally {
        await test.close();
      }
    });

    it('says what was asked for and records nothing unless record was requested', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const policy = test.tools.find((candidate) => candidate.name === 'computer_request')!.approval!;
        const see = await policy.describe({ target: { scope: 'desktop' }, reason: 'Look', access: ['see'] });
        expect(see).toMatchObject({
          title: 'Let Po see your computer',
          summary: 'Po can see your whole desktop until you stop it. It cannot click or type.',
        });
        expect(see.details?.map(({ label }) => label)).toEqual(['Target', 'Po can', 'Reason', 'Stop', 'Recording']);
        expect(see.details).toContainEqual({ label: 'Po can', value: 'See the screen' });
        expect(see.details?.at(-1)?.value).toMatch(/^Off\./u);
        const control = await policy.describe({ target: WINDOW, reason: 'Click', access: ['control', 'see'] });
        expect(control.title).toBe('Let Po control your computer');
        expect(control.details?.find(({ label }) => label === 'Recording')?.value).toMatch(/^Off\./u);
      } finally {
        await test.close();
      }
    });

    it('sends the model to the ordinary request when it reaches for the Live tool', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const tool = test.tools.find((candidate) => candidate.name === 'computer_live_request')!;
        expect(tool.description).toContain('use computer_request');
        const submit = vi.fn();
        const input = {
          target: { scope: 'window', windowId: WINDOW.windowId },
          durationMinutes: 5,
          reason: 'fixture',
          capabilities: { vision: true, control: false, hybridInput: false },
          retention: 'ephemeral',
        };
        const outcome = await gateApproval({
          policy: tool.approval!,
          sessionId: test.context.sessionId,
          service: { submit, registerExecutor: () => () => undefined } as never,
          operation: { kind: 'tool', name: tool.name },
          toolCallId: 'model-call',
          input,
          arguments: input,
          caller: 'main',
        }).catch((error: unknown) => ({ ok: false, reason: String(error) }));
        expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining('Use computer_request instead') });
        expect(submit).not.toHaveBeenCalled();
        expect(test.targetList).not.toHaveBeenCalled();
      } finally {
        await test.close();
      }
    });

    it('offers its own window but never macOS security windows', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const own = { ...WINDOW, bundleId: 'ai.agimon.po.test', windowId: 'own' };
        const keychain = { ...WINDOW, bundleId: 'com.apple.keychainaccess', windowId: 'keychain' };
        test.targetList.mockResolvedValueOnce([own, WINDOW, keychain] as never);
        const list = test.tools.find((candidate) => candidate.name === 'computer_targets')!;
        const listed = JSON.stringify(await list.execute('list', {}, undefined, undefined, test.context as never));
        expect(listed).toContain('fixture.app');
        expect(listed).toContain('ai.agimon.po.test');
        expect(listed).not.toContain('keychainaccess');
        const policy = test.tools.find((candidate) => candidate.name === 'computer_request')!.approval!;
        const describe = (target: unknown) => () => policy.describe({ target, reason: 'fixture', access: ['see'] });
        expect(describe(keychain)).toThrow('security windows');
        expect(describe(own)).not.toThrow();
      } finally {
        await test.close();
      }
    });

    it('refuses a request that does not say exactly what it needs', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const policy = test.tools.find((candidate) => candidate.name === 'computer_request')!.approval!;
        const base = { target: WINDOW, reason: 'fixture' };
        for (const access of [undefined, [], 'see', ['control'], ['record'], ['see', 'see'], ['see', 'type']])
          expect(() => policy.describe({ ...base, access })).toThrow('List the access you need');
        expect(() => policy.describe({ ...base, access: ['see', 'control'], keepTrace: true })).toThrow(
          'record access',
        );
      } finally {
        await test.close();
      }
    });

    it('requires separate owner approval for background and exclusive control and blocks foreground actions at the broker', async () => {
      const test = await fixture();
      const input = {
        target: WINDOW,
        reason: 'Read the document',
        access: ['see', 'control'],
        execution: 'background',
      };
      try {
        await test.activate(input);
        const policy = test.tools.find((tool) => tool.name === 'computer_request')!.approval!;
        expect((await policy.describe(input)).summary).toContain('in the background');
        expect(await policy.applies!(input)).toBe(false);
        expect(await policy.applies!({ ...input, execution: undefined })).toBe(true);
        expect(
          test.nativeRequest.mock.calls.find(([, request]) => request.operation === 'activate')?.[1].payload,
        ).toMatchObject({ target: WINDOW, execution: 'background' });
        for (const change of [
          { target: { scope: 'desktop' } },
          { execution: 'other' },
          { access: ['see', 'record'] },
          { access: ['see', 'hear'] },
        ])
          expect(() => policy.describe({ ...input, ...change })).toThrow('Background access requires');
        const control = test.serverScope.resolve(COMPUTER_CONTROL_CONTRACT)!;
        const signal = new AbortController().signal;
        for (const action of [
          { kind: 'press' },
          { kind: 'focus' },
          { kind: 'perform', action: 'AXRaise' },
          { kind: 'type', text: 'test' },
        ]) {
          const result = await control.act({ ...action, snapshotId: '1', elementRef: 'button' }, signal);
          expect(result.failed).toBe(true);
        }
        expect(test.nativeRequest.mock.calls.filter(([, request]) => request.operation === 'act')).toHaveLength(0);
      } finally {
        await test.close();
      }
    });

    it('sends the approved access to Desktop', async () => {
      const test = await fixture();
      try {
        await test.activate({ access: ['see'] });
        const activation = test.nativeRequest.mock.calls.find(([, request]) => request.operation === 'activate');
        expect(activation?.[1].payload).toMatchObject({ access: ['see'] });
      } finally {
        await test.close();
      }
    });

    it('keeps long window identities and reasons whole without overflowing detail rows', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const policy = test.tools.find((candidate) => candidate.name === 'computer_request')!.approval!;
        const target = {
          ...WINDOW,
          applicationName: 'a'.repeat(256),
          windowTitle: 'w'.repeat(1024),
          bundleId: 'b'.repeat(512),
          windowId: 'i'.repeat(256),
        };
        const reason = `  ${'r'.repeat(396)}  `;
        const description = await policy.describe({
          target,
          reason,
          access: ['see', 'control', 'record'],
          keepTrace: true,
        });
        expect(description.summary).toBe('Po can see and control the selected window until you stop it.');
        expect(description.details).toHaveLength(11);
        expect(description.details?.every(({ label, value }) => label.length <= 60 && value.length <= 300)).toBe(true);
        expect(description.details?.map(({ label }) => label)).toEqual([
          'Application',
          'Window',
          'Po can',
          'Reason',
          'Stop',
          'Recording',
          'Saved to',
          'Who can open it',
          'Bundle ID',
          'Process ID',
          'Window ID',
        ]);
        expect(description.details).toEqual(
          expect.arrayContaining([
            { label: 'Application', value: target.applicationName },
            { label: 'Window', value: 'See full window below.' },
            { label: 'Bundle ID', value: 'See full bundle id below.' },
            { label: 'Process ID', value: '42' },
            { label: 'Window ID', value: target.windowId },
            { label: 'Recording', value: 'Screen and audio recording, action trace and window images' },
          ]),
        );
        expect(description.content).toBe(
          `Window:\n${target.windowTitle}\n\nReason:\n${reason}\n\nBundle ID:\n${target.bundleId}`,
        );
      } finally {
        await test.close();
      }
    });

    it('refuses computer_request without a host approvedCall marker and never claims Desktop', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const tool = test.tools.find((candidate) => candidate.name === 'computer_request')!;
        const input = { target: { scope: 'desktop' }, reason: 'fixture', access: ['see', 'control'] };
        expect(await refused(tool.execute('direct', input, undefined, undefined, test.context))).toMatchObject({
          isError: true,
        });
        expect(test.claimed).not.toHaveBeenCalled();
        expect(test.nativeRequest.mock.calls.some(([, request]) => request.operation === 'activate')).toBe(false);
      } finally {
        await test.close();
      }
    });

    it('waits for the hub activation receipt, claims by approval id, and rejects approval reuse', async () => {
      const test = await fixture();
      try {
        await test.enable();
        let finish!: () => void;
        const original = test.nativeRequest.getMockImplementation()!;
        test.nativeRequest.mockImplementation(async (scope, request) => {
          if (request.operation === 'activate') await new Promise<void>((resolve) => (finish = resolve));
          return original(scope, request);
        });
        let settled = false;
        const pending = test.approve({}, 'one').then((value) => {
          settled = true;
          return value;
        });
        await vi.waitFor(() => expect(test.claimed).toHaveBeenCalledWith('one'));
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        expect(settled).toBe(false);
        finish();
        expect(await pending).not.toHaveProperty('isError', true);
        expect(settled).toBe(true);
        await test.request('/agent/stop', {}, false, 'agent');
        await vi.waitFor(async () =>
          expect(await (await test.request('/agent/state', undefined, false, 'agent')).json()).toMatchObject({
            phase: 'inactive',
          }),
        );
        expect(await refused(test.approve({}, 'one'))).toMatchObject({ isError: true });
        expect(test.claimed).toHaveBeenCalledTimes(1);
      } finally {
        await test.close();
      }
    });

    it('releases the claim when activation fails', async () => {
      const test = await fixture();
      try {
        await test.enable();
        const original = test.nativeRequest.getMockImplementation()!;
        test.nativeRequest.mockImplementation(async (scope, request) => {
          if (request.operation === 'activate') throw new Error('hub refused');
          return original(scope, request);
        });
        expect(await refused(test.approve({}, 'failing'))).toMatchObject({ isError: true });
        expect(test.released).toHaveBeenCalledWith('failing');
      } finally {
        await test.close();
      }
    });

    it('lists targets through the namespace and refuses request without an approved call or from another session', async () => {
      const test = await fixture(true, '/fixture', true);
      try {
        await test.enable();
        await vi.waitFor(() => expect(test.registered.length).toBeGreaterThan(0));
        const namespace = test.registered.at(-1)!;
        const { members } = bindRun(namespace);
        expect(await members.targets!()).toEqual([{ scope: 'desktop' }, WINDOW]);
        expect(test.targetList).toHaveBeenCalled();
        const input = { target: { scope: 'desktop' }, reason: 'fixture', access: ['see', 'control'] };
        await expect(members.request!(input)).rejects.toThrow();
        await expect(
          bindRun(namespace, { sessionId: 'other', approvedCall: { approvalId: 'x' } }).members.request!(input),
        ).rejects.toThrow('another session');
        expect(test.claimed).not.toHaveBeenCalled();
        await bindRun(namespace, { approvedCall: { approvalId: 'ns' } }).members.request!(input);
        expect(test.claimed).toHaveBeenCalledWith('ns');
      } finally {
        await test.close();
      }
    });

    it('refuses a duration, because access lasts until it is stopped', async () => {
      const test = await fixture();
      try {
        await test.enable();
        expect(await refused(test.approve({ durationMinutes: 5 }))).toMatchObject({ isError: true });
        expect(test.claimed).not.toHaveBeenCalled();
        await test.approve({}, 'ok');
        expect(test.claimed).toHaveBeenCalledTimes(1);
      } finally {
        await test.close();
      }
    });

    it('refuses active actions once the grant lifetime has passed', async () => {
      const test = await fixture();
      try {
        const original = test.nativeRequest.getMockImplementation()!;
        test.nativeRequest.mockImplementation(async (scope, request) => {
          const result = await original(scope, request);
          return request.operation === 'activate' ? { ...(result as object), expiresAt: Date.now() + 150 } : result;
        });
        await test.activate();
        const action = test.tools.find((tool) => tool.name === 'computer_action')!;
        await vi.waitFor(async () =>
          expect(await (await test.request('/agent/state', undefined, false, 'agent')).json()).toMatchObject({
            phase: 'inactive',
          }),
        );
        expect(
          await action.execute(
            'late',
            { kind: 'press', snapshotId: '0', elementRef: 'button' },
            undefined,
            undefined,
            {} as never,
          ),
        ).toMatchObject({ isError: true });
        expect(test.nativeRequest.mock.calls.filter(([, request]) => request.operation === 'act')).toHaveLength(0);
      } finally {
        await test.close();
      }
    });
    it('reports Doctor states in order, keeps Doctor enabled when blocked, and never selects the mode', async () => {
      const test = await fixture();
      try {
        const mode = test.modes[0]!;
        const idle = await mode.handleAction('doctor', {}, test.execution);
        expect(idle).toMatchObject({
          message:
            'Po Desktop: connected. Computer use setting: on. This session: Computer Use mode off, idle. If control does not start, check Accessibility and Screen and system audio recording in Settings > permissions on the Mac.',
        });
        expect(test.context.selection.state?.['mode']).not.toContain('computer-use');

        test.setEnabled(false);
        const blocked = test.publishMode.mock.calls.at(-1)?.[0] as
          | { condition?: string; detail?: string; actions?: readonly { id: string; enabled?: boolean }[] }
          | undefined;
        expect(blocked?.condition).toBe('blocked');
        expect(blocked?.detail).toBe('Turn on computer use in Po Desktop Settings first.');
        expect(blocked?.actions?.find((action) => action.id === 'doctor')?.enabled).not.toBe(false);
        expect(blocked?.actions?.find((action) => action.id === 'activate')?.enabled).toBe(false);
        expect(await mode.handleAction('doctor', {}, test.execution)).toMatchObject({
          message: 'Po Desktop: connected. Computer use setting: off. Turn it on in Po Desktop Settings.',
        });
        expect(test.context.selection.state?.['mode']).not.toContain('computer-use');
        await expect(mode.handleAction('activate', {}, test.execution)).rejects.toThrow(
          'Turn on computer use in Po Desktop Settings first.',
        );

        test.setEnabled(true);
        const stateSpy = vi.spyOn(ComputerUseRequestBroker.prototype, 'state').mockImplementationOnce(() => {
          throw new Error('status read failed');
        });
        expect(await mode.handleAction('doctor', {}, test.execution)).toMatchObject({
          message:
            'Po Desktop: connected. Computer use setting: on. Status: unavailable. Po could not read the status from Po Desktop. Try again in a moment.',
        });
        expect(test.context.selection.state?.['mode']).not.toContain('computer-use');
        stateSpy.mockRestore();

        test.disconnect();
        expect(await mode.handleAction('doctor', {}, test.execution)).toMatchObject({
          message: 'Po Desktop: not connected. Open Po Desktop on your Mac, then run Doctor again.',
        });
        await expect(mode.handleAction('activate', {}, test.execution)).rejects.toThrow(
          'Open Po Desktop on your Mac first.',
        );
      } finally {
        await test.close();
      }
    });

    it('uses person-facing status chip labels for active and inactive phases', async () => {
      const test = await fixture();
      try {
        await test.activate();
        expect(test.context.client.setStatus).toHaveBeenCalledWith('po-computer-use', 'Computer use: active');
        await test.modes[0]!.handleAction('deactivate', {}, test.execution);
        await vi.waitFor(() =>
          expect(test.context.client.setStatus).toHaveBeenLastCalledWith('po-computer-use', undefined),
        );
      } finally {
        await test.close();
      }
    });
  });

  describe('direct tool output contract', () => {
    it('passes assertToolContract for computer_targets, computer_state, computer_action, computer_exec, computer_request, and computer_live_request', async () => {
      const test = await fixture();
      try {
        await test.activate();
        await assertToolContract(
          test.tools.find((tool) => tool.name === 'computer_targets')!,
          {
            context: test.context,
            args: {},
            boundedOutput: 'computer_targets returns the bounded list of desktop/window targets',
          },
        );
        await assertToolContract(
          test.tools.find((tool) => tool.name === 'computer_state')!,
          {
            context: test.context,
            args: { includeScreenshot: false },
            boundedOutput: 'computer_state returns a bounded accessibility observation snapshot',
          },
        );
        await assertToolContract(
          test.tools.find((tool) => tool.name === 'computer_action')!,
          {
            context: test.context,
            args: { kind: 'press', snapshotId: '0', elementRef: 'button' },
            boundedOutput: 'computer_action returns a small action-applied receipt',
          },
        );
        await assertToolContract(
          test.tools.find((tool) => tool.name === 'computer_exec')!,
          {
            context: test.context,
            args: { scriptPath: 'missing.js', input: {} },
            boundedOutput: 'computer_exec returns bounded script execution output or failure details',
          },
        );
        // computer_request and computer_live_request require host-owner approval; verify schema, spoof, and abort contracts.
        const requestTool = test.tools.find((tool) => tool.name === 'computer_request')!;
        const liveTool = test.tools.find((tool) => tool.name === 'computer_live_request')!;
        await expect(
          assertToolContract(requestTool, {
            context: test.context,
            args: { target: { scope: 'desktop' }, reason: 'Contract check', access: ['see'] },
            boundedOutput: 'computer_request returns a small grant activation receipt',
          }),
        ).rejects.toThrow();
        await expect(
          assertToolContract(liveTool, {
            context: test.context,
            args: {
              target: { scope: 'desktop' },
              durationMinutes: 5,
              capabilities: { vision: true, control: false, hybridInput: false },
              reason: 'Contract check',
              retention: 'ephemeral',
            },
            boundedOutput: 'computer_live_request returns a small phase-active receipt',
          }),
        ).rejects.toThrow();
      } finally {
        await test.close();
      }
    });
  });
});
