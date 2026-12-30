import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import type {
  PoHeadlessSelectionChange,
  SessionSwitchRequest,
  SessionSwitchCoordinator,
} from '../../../../../src/exports/headless';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { createSessionSwitch } from '../../../../../src/services/sessionSwitch';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';
import { createModeSwitchView } from '../../../../../src/systems/main/adapters/headlessHostSupport';

async function fixture() {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const scope = await PoServerScope.open('session', hostScope);
  let pending!: SessionSwitchRequest;
  let applying = false;
  const request = vi.fn(async (change: SessionSwitchRequest) => {
    await change.validate(change.to);
    pending = change;
    return { status: 'accepted', id: 'switch', settled: new Promise(() => {}) };
  });
  const host = new HeadlessHost(scope, {
    candidates: [],
    selection: { preset: 'dev', activeLayers: [], domains: [], state: {} },
    context: (selection) => ({ selection }) as never,
    applyTools: () => {},
    applyResources: () => {},
    settingsSwitch: () => ({ request, isApplying: () => applying }) as unknown as SessionSwitchCoordinator,
    validateSwitch: (selection) => {
      if (selection.profile === 'pinned') throw new Error('Pinned');
    },
  });
  await host.select({});
  return {
    host,
    request,
    async apply() {
      await pending.validate(pending.to);
      const snapshot = await pending.snapshot?.();
      applying = true;
      try {
        await pending.apply();
      } catch (error) {
        await pending.rollback?.(snapshot);
        throw error;
      } finally {
        applying = false;
      }
    },
  };
}

describe('coordinated session selection', () => {
  const cases: [PoHeadlessSelectionChange, string, string[], object][] = [
    [{ axis: 'profile', profile: 'writer' }, 'profile', ['writer'], { profile: 'writer' }],
    [{ axis: 'preset', preset: 'work' }, 'preset', ['work'], { preset: 'work' }],
    [{ axis: 'domains', domains: ['design'] }, 'domains', ['design'], { domains: ['design'] }],
    [{ axis: 'state', key: 'mode', values: ['help'] }, 'mode', ['help'], { state: { mode: ['help'] } }],
  ];
  it.each(cases)('admits %j without mutating settings or overrides', async (change, axis, to, expected) => {
    const { host, request, apply } = await fixture();
    try {
      const previous = structuredClone(host.context.selection);
      const onAccepted = vi.fn();
      const afterApply = vi.fn(async () => {});
      await host.changeSelection(change, { onAccepted, afterApply });
      expect(onAccepted).toHaveBeenCalledWith(expect.objectContaining({ status: 'accepted', id: 'switch' }));
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ to: { [axis]: to } }));
      expect(host.context.selection).toEqual(previous);
      expect(host.status.ready).toBe(true);
      expect(host.inheritedPatch({ preset: 'default', domains: [], profile: 'other' })).toEqual({
        preset: 'default',
        domains: [],
        profile: 'other',
      });
      expect(afterApply).not.toHaveBeenCalled();
      await apply();
      expect(host.context.selection).toMatchObject(expected);
      expect(request).toHaveBeenCalledOnce();
      expect(afterApply).toHaveBeenCalledOnce();
    } finally {
      await host.close();
    }
  });
  it('replaces an intervening full set, compensating to live state rather than the admission source', async () => {
    const { host, request, apply } = await fixture();
    try {
      await host.inheritSelection({ domains: ['a'] });
      const onAdmission = vi.fn();
      await host.changeSelection(
        { axis: 'domains', domains: ['c'] },
        {
          requestId: 'pick-c',
          onAdmission,
          afterApply: async () => {
            expect(host.context.selection.domains).toEqual(['c']);
            throw new Error('Publish failed');
          },
        },
      );
      expect(onAdmission).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]?.[0]).toMatchObject({
        requestId: 'pick-c',
        ops: { domains: { kind: 'set', values: ['c'] } },
      });
      await host.inheritSelection({ domains: ['b'] });
      await expect(apply()).rejects.toThrow('Publish failed');
      expect(host.context.selection.domains).toEqual(['b']);
    } finally {
      await host.close();
    }
  });
  it('rejects invalid requests and rolls back failed reconciliation including the override', async () => {
    const { host, apply } = await fixture();
    try {
      await expect(host.changeSelection({ axis: 'profile', profile: 'pinned' })).rejects.toThrow('Pinned');
      host.subscribeSelection((selection) => {
        if (selection.profile === 'writer') throw new Error('Integration unavailable');
      });
      await host.changeSelection({ axis: 'profile', profile: 'writer' });
      await expect(apply()).rejects.toThrow('Integration unavailable');
      expect(host.context.selection.profile).toBeUndefined();
      expect(host.inheritedPatch({ profile: 'other' })).toEqual({ profile: 'other' });
      expect(host.status.ready).toBe(true);
    } finally {
      await host.close();
    }
  });
  it('revalidates against live selections without intercepting defaults or other state', async () => {
    const { host, request, apply } = await fixture();
    try {
      await host.changeSelection({ axis: 'state', key: 'plugins', values: ['code'] });
      await host.changeSelection({ axis: 'preset', preset: 'dev' });
      expect(request).not.toHaveBeenCalled();
      await host.changeSelection({ axis: 'domains', domains: ['design'] });
      await host.inheritSelection({ profile: 'other' });
      await apply();
      expect(host.context.selection).toMatchObject({ profile: 'other', domains: ['design'] });
    } finally {
      await host.close();
    }
  });
});

it('correlates overlapping mode picks across asynchronous owner boundaries without leaking to apply', async () => {
  const get = createModeSwitchView(createNodePlatform().asyncContext);
  const request = vi.fn(async (item: SessionSwitchRequest) => {
    expect(view.hasActive?.()).toBe(false);
    return { id: item.requestId, status: 'accepted' };
  });
  const service = { request, hasActive: () => false } as unknown as SessionSwitchCoordinator;
  const view = get(service)!;
  await Promise.all(
    ['plan', 'trace'].map(async (id) => {
      const onAdmission = vi.fn();
      await view.withModePick!({ id, enabled: true, requestId: id, onAdmission }, async () => {
        await Promise.resolve();
        expect(get(service)?.hasActive?.()).toBe(true);
        await get(service)!.request({
          from: { mode: [] },
          to: { mode: [id] },
          signal: new AbortController().signal,
          authority: id,
          validate: vi.fn(),
          apply: vi.fn(),
        });
      });
      expect(onAdmission).toHaveBeenCalledWith({ id, status: 'accepted' });
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: id,
          requiresMode: id,
          signal: undefined,
          irreversible: true,
          ops: { mode: { kind: 'patch', add: [id] } },
        }),
      );
    }),
  );
});

it('queues rapid admissions to the same mode and continues after rejection', async () => {
  const view = createModeSwitchView(createNodePlatform().asyncContext)({} as SessionSwitchCoordinator)!;
  const intent = { id: 'plan', enabled: true, requestId: 'one', onAdmission: vi.fn() };
  const events: string[] = [];
  const first = view.withModePick!(intent, async () => {
    events.push('start');
    await Promise.resolve();
    events.push('end');
    throw new Error('Unavailable');
  });
  const next = view.withModePick!({ ...intent, enabled: false, requestId: 'two' }, async () => {
    events.push('next');
  });
  await expect(first).rejects.toThrow('Unavailable');
  await next;
  expect(events).toEqual(['start', 'end', 'next']);
});

it('activates a final preset, domains and profile together, retaining all override axes', async () => {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const scope = await PoServerScope.open('session', hostScope);
  let applying: string | undefined;
  const coordinator = createSessionSwitch({
    session: 'test',
    reserve: () => ({ waitForIdle: async () => {}, release: () => {} }),
    source: async () => ({ branch: 'main', revision: 1, settings: 'stable' }),
    compact: async () => undefined,
    checkpointCurrent: async () => false,
    save: async () => {},
    report: () => {},
    applicationId: () => applying,
    applying: async (id, apply) => {
      applying = id;
      try {
        return await apply();
      } finally {
        applying = undefined;
      }
    },
  });
  const host = new HeadlessHost(scope, {
    candidates: [],
    selection: { preset: 'dev', activeLayers: [], domains: [], state: {} },
    context: (selection) => ({ selection }) as never,
    applyTools: () => {},
    applyResources: () => {},
    resolveSelection: (selection) => {
      if (selection.preset === 'work' && selection.profile !== 'writer') throw new Error('Intermediate selection');
      return selection;
    },
    settingsSwitch: () => coordinator.service,
  });
  try {
    await host.select({});
    const activated = vi.fn();
    host.subscribeSelection(activated);
    const afterApply = vi.fn(async () => {});
    let done: Promise<unknown> | undefined;
    for (const change of [
      { axis: 'preset', preset: 'work' },
      { axis: 'domains', domains: ['code'] },
      { axis: 'profile', profile: 'writer' },
    ] satisfies PoHeadlessSelectionChange[]) {
      await host.changeSelection(change, {
        afterApply,
        onAdmission: (admission) => {
          done = admission.settled;
        },
      });
    }
    expect(await done).toMatchObject({ phase: 'complete' });
    expect(activated).toHaveBeenCalledOnce();
    expect(host.context.selection).toMatchObject({ preset: 'work', domains: ['code'], profile: 'writer' });
    expect(afterApply).toHaveBeenCalledTimes(3);
    expect(host.inheritedPatch({ preset: 'default', domains: [], profile: 'other' })).toEqual({});
  } finally {
    await coordinator.close();
    await host.close();
  }
});
