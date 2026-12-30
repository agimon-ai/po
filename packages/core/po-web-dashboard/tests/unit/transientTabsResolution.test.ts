import {
  defineWebPlugin,
  type ActivityGroupContribution,
  type SessionLiveStatus,
  type SessionTransientTabRequest,
  type TransientTabResolveContext,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { afterEach, expect, it, vi } from 'vitest';

import { installSessionWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import {
  openTransientTab,
  resetTransientTabs,
  resolveTransientTab,
  retargetTransientTab,
  transientTabsStore,
  updateTransientTabLabel,
} from '../../src/web/stores/transientTabsStore';

const tab = { id: 'step', label: 'Step', panel: () => null };
const request: SessionTransientTabRequest = {
  version: 1,
  groupId: 'tasks',
  descriptor: { v: 1, kind: 'detail', params: { id: '7' } },
};
const live: SessionLiveStatus = {
  authorization: 'read-only',
  connection: 'connected',
  freshness: 'live',
  authGeneration: 'a',
};
function context(
  controller = new AbortController(),
  status: () => SessionLiveStatus | undefined = () => live,
): TransientTabResolveContext {
  return {
    sessionId: 's',
    signal: controller.signal,
    slotProps: { sessionId: 's', resolveSessionLiveStatus: status } as unknown as WebPluginSlotProps,
  };
}
function install(resolve?: ActivityGroupContribution['resolveTransientTab']) {
  const restore = vi.fn(() => tab);
  const group = {
    name: 'tasks',
    keys: 't',
    transientTab: () => tab,
    restoreTransientTab: restore,
    resolveTransientTab: resolve,
  };
  installSessionWebPlugins('s', [defineWebPlugin({ id: 'board', activityGroups: [group] })]);
  return restore;
}

afterEach(() => {
  resetTransientTabs();
  resetWebPlugins();
  vi.useRealTimers();
});

it('retargets atomically and updates translated titles without remounting or touching sibling sessions', () => {
  const onOpen = vi.fn();
  const onClose = vi.fn();
  openTransientTab('s', { ...tab, translateLabel: () => 'old', retainComposer: true, onOpen, onClose });
  openTransientTab('other', tab);
  const notify = vi.fn();
  const stop = transientTabsStore.subscribe(notify);
  try {
    const patch = { targetSessionId: 'child', presentation: 'childConversation', retainComposer: false } as const;
    retargetTransientTab('s', 'step', patch);
    expect(transientTabsStore.state.s?.[0]).toMatchObject({ ...tab, ...patch });
    retargetTransientTab('s', 'step', patch);
    retargetTransientTab('absent', 'step', patch);
    expect(notify).toHaveBeenCalledOnce();
    updateTransientTabLabel('s', 'step', '#abcde');
    updateTransientTabLabel('s', 'step', '#abcde');
    expect(transientTabsStore.state.s?.[0]?.translateLabel).toBeUndefined();
    retargetTransientTab('s', 'step', { targetSessionId: null, presentation: null });
    expect(transientTabsStore.state.s?.[0]).toMatchObject({
      label: '#abcde',
      panel: tab.panel,
      retainComposer: false,
      presentation: undefined,
      targetSessionId: undefined,
    });
    expect(notify).toHaveBeenCalledTimes(3);
    expect(transientTabsStore.state.other?.[0]).toBe(tab);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    stop.unsubscribe();
  }
});

it('waits for delayed registration and snapshot readiness without calling Tasks handoff or opening a tab', async () => {
  const pending = resolveTransientTab(request, context());
  let hydrate!: () => void;
  const snapshot = new Promise<void>((resolve) => {
    hydrate = resolve;
  });
  const provider = vi.fn(async () => {
    await snapshot;
    return { status: 'resolved', tab } as const;
  });
  const restore = install(provider);
  installSessionWebPlugins('other', []);
  expect(provider).toHaveBeenCalledOnce();
  hydrate();
  await expect(pending).resolves.toEqual({ status: 'resolved', tab });
  expect(restore).not.toHaveBeenCalled();
  expect(transientTabsStore.state.s).toBeUndefined();
});

it('never repurposes a module-swap restore hook on older providers', async () => {
  const restore = install();
  await expect(resolveTransientTab(request, context())).resolves.toMatchObject({ status: 'unavailable' });
  expect(restore).not.toHaveBeenCalled();
});

it('rejects mismatched owners, missing permissions and unsupported descriptor versions before dispatch', async () => {
  const provider = vi.fn(async () => ({ status: 'resolved', tab }) as const);
  install(provider);
  for (const ctx of [
    context(undefined, () => undefined),
    { ...context(), sessionId: 'other' },
    context(undefined, () => ({ ...live, authorization: 'unknown' })),
  ]) {
    await expect(resolveTransientTab(request, ctx)).resolves.toMatchObject({ status: 'denied' });
  }
  await expect(resolveTransientTab({ ...request, version: 2 as 1 }, context())).resolves.toMatchObject({
    status: 'unavailable',
  });
  expect(provider).not.toHaveBeenCalled();
});

it.each(['denied', 'stale-generation'] as const)('rechecks live authorization after resolution: %s', async (status) => {
  let current = live;
  install(async () => {
    current = status === 'denied' ? { ...live, authorization: 'denied' } : { ...live, authGeneration: 'b' };
    return { status: 'resolved', tab };
  });
  await expect(
    resolveTransientTab(
      request,
      context(undefined, () => current),
    ),
  ).resolves.toMatchObject({ status });
});

it('fails closed on malformed results instead of leaving the request pending', async () => {
  install(async () => undefined as never);
  await expect(resolveTransientTab(request, context())).resolves.toEqual({
    status: 'unavailable',
    reason: 'invalid-result',
  });
});
it('drops results from replaced modules and handles provider exceptions without leaking errors', async () => {
  install(async () => {
    install(async () => {
      throw new Error('internal details');
    });
    return { status: 'resolved', tab };
  });
  await expect(resolveTransientTab(request, context())).resolves.toEqual({
    status: 'unavailable',
    reason: 'provider-changed',
  });
  await expect(resolveTransientTab(request, context())).resolves.toEqual({
    status: 'unavailable',
    reason: 'resolution-failed',
  });
});

it.each(['timeout', 'cancelled'])('bounds both registry and uncooperative provider waits: %s', async (reason) => {
  vi.useFakeTimers();
  async function run() {
    const controller = new AbortController();
    const pending = resolveTransientTab(request, context(controller));
    if (reason === 'cancelled') controller.abort();
    else await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({ status: 'unavailable', reason });
  }
  await run();
  const aborted = vi.fn();
  const provider = vi.fn((_request: SessionTransientTabRequest, ctx: TransientTabResolveContext) => {
    ctx.signal.addEventListener('abort', aborted);
    return new Promise<never>(() => {});
  });
  install(provider);
  expect(provider).not.toHaveBeenCalled();
  await run();
  expect(aborted).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
