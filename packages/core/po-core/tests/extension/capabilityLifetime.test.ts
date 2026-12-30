import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Option } from 'effect';
import { expect, it, vi } from 'vitest';

import { asContribution, defineActivity, defineHook, defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type PoHeadlessExecutionContext,
  type PoHeadlessActivity,
  type PoHeadlessHook,
  type PoHeadlessResource,
  type PoHeadlessTool,
} from '../../src/schemas/headless';
import type { PoApiContext } from '../../src/schemas/packageApi';
import { PoInvocation } from '../../src/schemas/pluginAbi';
import type { PoServerBundleEntry } from '../../src/schemas/serverBundle';
import { PO_TRANSACTION_FACTORY_CONTRACT } from '../../src/schemas/serverTransaction';
import { leasedTool, makeGenerationGate } from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import { fenceHostContext, PeerProfileLease } from '../../src/services/hostServices/fence';
import { createPoServerHost } from '../../src/services/serverHost';

function session(): PoApiContext {
  return { scope: 'session', sessionId: 'test', cwd: '/repo', onNotice: vi.fn() };
}

it('leases frozen tool descriptors without eagerly evaluating live getters', () => {
  let text = 'before';
  const snippet = vi.fn(() => text);
  const tool = Object.freeze(
    Object.defineProperty({ name: 'example', execute: vi.fn() }, 'promptSnippet', { get: snippet }),
  ) as unknown as PoHeadlessTool;
  const host = createPoServerHost({ scope: 'session', context: session() });
  const gate = makeGenerationGate();
  const leased = leasedTool(tool, gate, host, gate.signal);
  expect(snippet).not.toHaveBeenCalled();
  text = 'after';
  expect(leased.promptSnippet).toBe('after');
  expect(leased.execute).not.toBe(tool.execute);
  host.dispose();
});

it('withdraws a Fast claim separately from an approval with the same id', () => {
  const releaseFast = vi.fn();
  const context = session();
  context.computerUse = {
    claimFast: vi.fn(),
    releaseFast,
    releaseApproved: vi.fn(),
  } as unknown as PoApiContext['computerUse'];
  const lease = new PeerProfileLease();
  let open = true;
  const desktop = fenceHostContext(context, () => open, lease).computerUse!;
  desktop.claimFast!('one', 'phone');
  desktop.releaseApproved!('one');
  open = false;
  expect(desktop.releaseFast).toBeUndefined();
  lease.release();
  lease.release();
  expect(releaseFast).toHaveBeenCalledExactlyOnceWith('one');
});

it('releases only the current desktop claim after host access ends', () => {
  const releaseApproved = vi.fn();
  const context = session();
  context.computerUse = { claimApproved: vi.fn(), releaseApproved } as unknown as PoApiContext['computerUse'];
  const first = new PeerProfileLease();
  const second = new PeerProfileLease();
  let open = true;
  const desktop = fenceHostContext(context, () => open, first).computerUse!;
  desktop.claimApproved!('one');
  const release = desktop.releaseApproved!;
  fenceHostContext(context, () => true, second).computerUse!.claimApproved!('one');
  open = false;
  expect(() => release('one')).toThrow('Host activation ended');
  desktop.releaseApproved?.('one');
  first.release();
  expect(releaseApproved).not.toHaveBeenCalled();
  second.release();
  second.release();
  expect(releaseApproved).toHaveBeenCalledExactlyOnceWith('one');
});

it('withdraws peer profiles once and never lets a retired owner clear its successor', async () => {
  const setPeerProfile = vi.fn();
  const context = session();
  context.sessionCommunication = { setPeerProfile } as unknown as PoApiContext['sessionCommunication'];
  const first = new PeerProfileLease();
  const second = new PeerProfileLease();
  let open = true;
  const endpoint = fenceHostContext(context, () => open, first).sessionCommunication!;
  const retained = endpoint.setPeerProfile!;
  await retained({ catalogKey: 'one', label: 'one', capabilities: [] });
  await fenceHostContext(context, () => true, second).sessionCommunication!.setPeerProfile!({
    catalogKey: 'two',
    label: 'two',
    capabilities: [],
  });
  open = false;
  expect(() => retained(undefined)).toThrow('Host activation ended');
  await endpoint.setPeerProfile?.(undefined);
  first.release();
  expect(setPeerProfile).toHaveBeenCalledTimes(2);
  second.release();
  second.release();
  expect(setPeerProfile).toHaveBeenCalledTimes(3);
  expect(setPeerProfile).toHaveBeenLastCalledWith(undefined);
});

it('clears retired voice presence once and never lets a retired owner clear its successor', () => {
  const publishVoicePresence = vi.fn();
  const context = session();
  context.publishVoicePresence = publishVoicePresence;
  const first = new PeerProfileLease();
  const second = new PeerProfileLease();
  let firstOpen = true;
  let secondOpen = true;
  const retiring = fenceHostContext(context, () => firstOpen, first);
  const retained = retiring.publishVoicePresence!;
  retained({ mode: 'live', state: 'active' });
  const successor = fenceHostContext(context, () => secondOpen, second);
  successor.publishVoicePresence!({ mode: 'daily', state: 'active' });
  firstOpen = false;
  expect(() => retained(undefined)).toThrow('Host activation ended');
  expect(() => retiring.publishVoicePresence?.(undefined)).not.toThrow();
  first.release();
  expect(publishVoicePresence).toHaveBeenCalledTimes(2);
  secondOpen = false;
  successor.publishVoicePresence?.(undefined);
  second.release();
  second.release();
  expect(publishVoicePresence).toHaveBeenCalledTimes(3);
  expect(publishVoicePresence).toHaveBeenLastCalledWith(undefined);
});

it.each(['static', 'copy', 'dynamic', 'impersonator'])(
  'binds participant trust only to the attested pair: %s',
  async (kind) => {
    const host = createPoServerHost({ scope: 'session', context: session() });
    const scope = await PoServerScope.open('session');
    const observed: boolean[] = [];
    const plugin = defineEffectServerPlugin({
      name: '@agimon-ai/po-help',
      session: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              observed.push(Option.isSome(yield* Effect.serviceOption(PO_TRANSACTION_FACTORY_CONTRACT)));
            }),
          ),
        ],
        contributions: {},
      },
    });
    const declaration: PoServerBundleEntry = {
      packageName: plugin.name,
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [],
    };
    const dynamic = { ...declaration, url: 'file:///untrusted.mjs' };
    try {
      await scope.serve({ host, platform: createNodePlatform() });
      scope.admitStaticParticipant(declaration, plugin);
      expect(() => scope.admitStaticParticipant(dynamic, plugin)).toThrow('static participant');
      await scope.install([
        {
          declaration: kind === 'dynamic' ? dynamic : kind === 'copy' ? { ...declaration } : declaration,
          plugin: kind === 'impersonator' ? { ...plugin } : plugin,
        },
      ]);
      expect(observed).toEqual([kind === 'static']);
    } finally {
      await scope.dispose();
      host.dispose();
    }
  },
);

it.each(['live', 'aborted', 'retired'])('admits delayed activity callbacks only while live: %s', async (state) => {
  const host = createPoServerHost({ scope: 'session', context: session() });
  const scope = await PoServerScope.open('session');
  const activities: PoHeadlessActivity[] = [];
  const notify = vi.fn(() => undefined);
  const caller = new AbortController();
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let completion!: Promise<boolean>;
  const activity = defineActivity(
    Effect.map(PoInvocation, (invocation) => ({
      name: 'delayed',
      start() {
        completion = paused.then(async () =>
          Exit.isSuccess(await invocation.runExit(Effect.sync(notify), { signal: caller.signal })),
        );
        return () => {};
      },
    })),
  );
  const plugin = defineEffectServerPlugin({
    name: 'delayed',
    session: { roots: [defineRoot(Effect.void, { activities: [activity] })], contributions: {} },
  });
  try {
    await scope.serve({ host, platform: createNodePlatform() });
    await scope.bind(PoHeadlessHost, {
      registerActivity(value: PoHeadlessActivity) {
        activities.push(value);
        return { dispose: vi.fn() };
      },
    } as unknown as PoHeadlessHostService);
    await scope.install([plugin]);
    await activities[0]!.start({} as PoHeadlessExecutionContext);
    if (state === 'aborted') caller.abort();
    if (state === 'retired') await scope.uninstall([plugin.name]);
    resume();
    expect(await completion).toBe(state === 'live');
    expect(notify).toHaveBeenCalledTimes(state === 'live' ? 1 : 0);
  } finally {
    await scope.dispose();
    host.dispose();
  }
});

it('surfaces host failures when withdrawing an owned peer profile', async () => {
  const context = session();
  context.sessionCommunication = {
    setPeerProfile(profile: unknown) {
      if (!profile) throw new Error('profile storage failed');
    },
  } as unknown as PoApiContext['sessionCommunication'];
  const lease = new PeerProfileLease();
  const endpoint = fenceHostContext(context, () => true, lease).sessionCommunication!;
  await endpoint.setPeerProfile!({ catalogKey: 'one', label: 'one', capabilities: [] });
  expect(() => lease.release()).toThrow('profile storage failed');
});

it('admits hook and resource dispatch after activity startup settles but not after retirement', async () => {
  const host = createPoServerHost({ scope: 'session', context: session() });
  const scope = await PoServerScope.open('session');
  const context = { signal: new AbortController().signal } as PoHeadlessExecutionContext;
  let activity!: PoHeadlessActivity;
  let hook!: PoHeadlessHook;
  let resource!: PoHeadlessResource;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let dispatch!: Promise<unknown>;
  const handle = vi.fn(() => undefined);
  const read = vi.fn(() => 'ready');
  const startup = defineActivity(
    Effect.succeed({
      name: 'startup',
      start() {
        dispatch = paused.then(() => {
          hook.handle({} as never, context);
          return resource.read(context);
        });
        return () => {};
      },
    }),
  );
  const plugin = defineEffectServerPlugin({
    name: 'startup',
    session: {
      roots: [defineRoot(Effect.void, { activities: [startup] })],
      contributions: {
        hooks: [
          defineHook(
            Effect.succeed({ event: 'operation_before' as const, name: 'guard', description: 'Guard', handle }),
          ),
        ],
        resources: [asContribution({ kind: 'context' as const, name: 'context', read })],
      },
    },
  });
  try {
    await scope.serve({ host, platform: createNodePlatform() });
    await scope.bind(PoHeadlessHost, {
      registerActivity(value: PoHeadlessActivity) {
        activity = value;
        return { dispose: vi.fn() };
      },
      registerHook(value: PoHeadlessHook) {
        hook = value;
        return { dispose: vi.fn() };
      },
      registerResource(value: PoHeadlessResource) {
        resource = value;
        return { dispose: vi.fn() };
      },
    } as unknown as PoHeadlessHostService);
    await scope.install([plugin]);
    await activity.start(context);
    resume();
    await expect(dispatch).resolves.toBe('ready');
    await scope.uninstall([plugin.name]);
    expect(() => hook.handle({} as never, context)).toThrow(/reloading/);
    expect(() => resource.read(context)).toThrow(/reloading/);
    expect(handle).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
  } finally {
    await scope.dispose();
    host.dispose();
  }
});
