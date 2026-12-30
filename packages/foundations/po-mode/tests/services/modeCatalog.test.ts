import {
  DI_TX_PARTICIPANT_SYMBOL,
  type DiCellFactory,
  type DiTransactionParticipant,
  type PreparedCellSwap,
} from '@agimon-ai/po-core/serverTransaction';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { ModeDescriptor, ModeState } from '../../src/exports';
import { createModeCatalogHost } from '../../src/services/catalog';
import { defineMode } from '../../src/services/modeDefinition';

const SOURCE = '@agimon-ai/test-mode';
const descriptor: ModeDescriptor = {
  source: SOURCE,
  id: 'test',
  label: 'Test',
  description: 'Test mode.',
  order: 10,
  actions: [
    {
      id: 'activate',
      label: 'Activate',
      description: 'Activate test mode.',
      contexts: ['tui', 'headless'],
      parameters: [],
    },
  ],
};
const state: ModeState = {
  activation: 'inactive',
  condition: 'ready',
  actions: [{ id: 'activate', enabled: true }],
};
const context = { sessionManager: { getSessionId: () => 'session-1' } } as ExtensionContext;

function setup(actionTimeoutMs = 100) {
  return createModeCatalogHost({ sessionKind: 'headless', context, actionTimeoutMs, runExit: Effect.runPromiseExit });
}

function reference(host: ReturnType<typeof setup>) {
  const record = host.list()[0];
  if (!record) throw new Error('owner was not registered');
  return {
    source: record.descriptor.source,
    id: record.descriptor.id,
    ownerGeneration: record.ownerGeneration,
    registrationId: record.registrationId,
  };
}

describe('mode catalog service', () => {
  it('registers, publishes, and removes owners directly', () => {
    const host = setup();
    const changed = vi.fn();
    host.subscribe(changed);
    const owner = host.registerOwner({ descriptor, initialState: state, handleAction: vi.fn() });
    expect(host.list()).toHaveLength(1);
    expect(changed).toHaveBeenCalledOnce();
    owner.publish({ ...state, activation: 'active' });
    expect(host.list()[0]?.state.activation).toBe('active');
    expect(host.getSnapshot().revision).toBe(2);
    // An identical republish is not a change: clients are not woken and the revision holds.
    owner.publish({ ...state, activation: 'active' });
    expect(host.getSnapshot().revision).toBe(2);
    expect(changed).toHaveBeenCalledTimes(2);
    owner.dispose();
    expect(host.list()).toEqual([]);
  });

  it('invokes the exact live owner and returns its current record', async () => {
    const host = setup();
    const action = vi.fn(async (_id, _arguments, execution) => {
      expect(execution.context).toBe(context);
      return { message: 'activated' };
    });
    host.registerOwner({ descriptor, initialState: state, handleAction: action });
    await expect(
      host.invoke(
        { operationId: 'operation-1', mode: reference(host), actionId: 'activate', arguments: {} },
        '@agimon-ai/test',
      ),
    ).resolves.toMatchObject({ operationId: 'operation-1', message: 'activated' });
    expect(action).toHaveBeenCalledOnce();
  });

  it('rejects conflicting owners and aborts timed-out actions', async () => {
    const host = setup(10);
    host.registerOwner({
      descriptor,
      initialState: state,
      handleAction: (_id, _arguments, execution) =>
        new Promise((_resolve, reject) => {
          execution.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });
    expect(() => host.registerOwner({ descriptor, initialState: state, handleAction: vi.fn() })).toThrow(
      /already has a live owner/u,
    );
    await expect(
      host.invoke(
        { operationId: 'operation-timeout', mode: reference(host), actionId: 'activate', arguments: {} },
        '@agimon-ai/test',
      ),
    ).rejects.toThrow(/timed out/u);
  });

  it('rejects unavailable actions and stale registrations before invoking an owner', async () => {
    const host = setup();
    const action = vi.fn(async () => undefined);
    const owner = host.registerOwner({ descriptor, initialState: state, handleAction: action });
    const mode = reference(host);
    const request = { operationId: 'operation', mode, actionId: 'activate', arguments: {} };

    await expect(host.invoke({ ...request, actionId: 'missing' }, SOURCE)).rejects.toThrow(/was not found/u);
    owner.publish({ ...state, actions: [{ id: 'activate', enabled: false, disabledReason: 'Not ready' }] });
    await expect(host.invoke(request, SOURCE)).rejects.toThrow('Not ready');
    owner.publish(state);
    owner.dispose();
    await expect(host.invoke(request, SOURCE)).rejects.toThrow(/unavailable/u);
    expect(action).not.toHaveBeenCalled();
    host.dispose();
    await expect(host.invoke(request, SOURCE)).rejects.toThrow(/disposed/u);
  });

  it('deduplicates an operation, fences conflicting requests, and aborts when its owner leaves', async () => {
    const host = setup();
    const owner = host.registerOwner({
      descriptor,
      initialState: state,
      handleAction: () => new Promise(() => undefined),
    });
    const request = { operationId: 'shared', mode: reference(host), actionId: 'activate', arguments: {} };
    const first = host.invoke(request, SOURCE);

    expect(host.invoke(request, SOURCE)).toBe(first);
    await expect(host.invoke(request, '@agimon-ai/other')).rejects.toThrow(/reused/u);
    await expect(host.invoke({ ...request, operationId: 'other' }, SOURCE)).rejects.toThrow(/active action/u);
    owner.dispose();
    await expect(first).rejects.toThrow(/aborted/u);
    host.dispose();
  });

  it('reports an owner failure and rejects actions outside the session context', async () => {
    const onError = vi.fn();
    const host = setup();
    host.registerOwner({
      descriptor: {
        ...descriptor,
        actions: [{ ...descriptor.actions[0]!, contexts: ['tui'] }],
      },
      initialState: state,
      handleAction: vi.fn(),
    });
    await expect(
      host.invoke({ operationId: 'unsupported', mode: reference(host), actionId: 'activate', arguments: {} }, SOURCE),
    ).rejects.toThrow(/unavailable in headless/u);
    host.dispose();

    const failingHost = setup();
    failingHost.registerOwner({
      descriptor,
      initialState: state,
      handleAction: () => {
        throw new Error('owner crashed');
      },
      onError,
    });
    await expect(
      failingHost.invoke(
        { operationId: 'failure', mode: reference(failingHost), actionId: 'activate', arguments: {} },
        SOURCE,
      ),
    ).rejects.toThrow('owner crashed');
    expect(onError).toHaveBeenCalledOnce();
    failingHost.dispose();
  });
});

it('rotates only semantic signatures, keeping identity and rejecting stale references', async () => {
  const host = setup();
  const action = vi.fn();
  const owner = host.registerOwner({ descriptor, initialState: state, handleAction: action });
  const ref = reference(host);
  const next = structuredClone(descriptor);
  next.actions[0]!.contexts.reverse();
  next.actions[0]!.label = 'Enter';
  owner.publishDefinition!(next, { ...state, activation: 'active' });
  expect(reference(host)).toEqual(ref);
  expect(host.list()[0]?.descriptor.actions[0]?.label).toBe('Enter');
  next.actions[0]!.parameters.push({ kind: 'boolean', name: 'confirm', label: 'Confirm', required: true });
  owner.publishDefinition!(next, state);
  expect(reference(host).ownerGeneration).toBe(ref.ownerGeneration);
  expect(reference(host).registrationId).not.toBe(ref.registrationId);
  const request = { operationId: 'op', mode: ref, actionId: 'activate', arguments: {} };
  await expect(host.invoke(request, SOURCE)).rejects.toMatchObject({ code: 'MODE_STALE_REGISTRATION' });
  await expect(host.invoke({ ...request, mode: reference(host) }, SOURCE)).rejects.toMatchObject({
    code: 'MODE_INVALID_ARGUMENTS',
  });
  expect(action).not.toHaveBeenCalled();
  expect(() => owner.publishDefinition!({ ...next, id: 'new' }, state)).toThrow(/identity/u);
  expect(host.list()[0]?.descriptor).toEqual(next);
  host.dispose();
});

it('aborts changed actions and fences late raw publications after rejection', async () => {
  const host = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const owner = host.registerOwner({
    descriptor,
    initialState: state,
    async handleAction() {
      await gate;
      owner.publish({ ...state, activation: 'active' });
    },
  });
  const request = { operationId: 'op', mode: reference(host), actionId: 'activate', arguments: {} };
  const pending = host.invoke(request, SOURCE);
  const next = structuredClone(descriptor);
  next.actions[0]!.contexts = ['tui'];
  owner.publishDefinition!(next, state);
  await expect(pending).rejects.toMatchObject({ code: 'MODE_ACTION_ABORTED' });
  release();
  await gate;
  expect(host.list()[0]?.state.activation).toBe('inactive');
  host.dispose();
});

it('rotates the registration and rejects a stale selection on a transition-only change', async () => {
  const host = setup();
  const action = vi.fn();
  const owner = host.registerOwner({ descriptor, initialState: state, handleAction: action });
  const mode = reference(host);
  const next = structuredClone(descriptor);
  next.actions[0]!.transition = 'deactivate';
  owner.publishDefinition!(next, state);
  expect(reference(host).ownerGeneration).toBe(mode.ownerGeneration);
  expect(reference(host).registrationId).not.toBe(mode.registrationId);
  await expect(
    host.invoke({ operationId: 'old', mode, actionId: 'activate', arguments: {} }, SOURCE),
  ).rejects.toMatchObject({ code: 'MODE_STALE_REGISTRATION' });
  expect(action).not.toHaveBeenCalled();
  host.dispose();
});

it('does not retain or announce a late aborted definition on reattachment', async () => {
  const host = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const retained = defineMode({
    descriptor,
    state: () => state,
    async handleAction() {
      await gate;
      retained.publishDefinition!({ ...descriptor, label: 'Stale' });
    },
  }).createOwner(undefined);
  const changed = vi.fn();
  retained.subscribe(changed);
  const handle = host.registerOwner(retained.definition);
  retained.attach(handle);
  const abort = new AbortController();
  const pending = host.invoke(
    { operationId: 'late', mode: reference(host), actionId: 'activate', arguments: {} },
    SOURCE,
    abort.signal,
  );
  abort.abort();
  await expect(pending).rejects.toMatchObject({ code: 'MODE_ACTION_ABORTED' });
  release();
  await gate;
  expect(changed).not.toHaveBeenCalled();
  handle.dispose();
  retained.detach();
  retained.attach(host.registerOwner({ ...retained.definition, descriptor: retained.currentDescriptor!() }));
  expect(host.list()[0]?.descriptor).toEqual(descriptor);
  host.dispose();
});

it('promotes only committed subscriptions and restores only committed owners', async () => {
  const values = new Map<object, unknown>();
  const swaps = new Map<object, () => void>();
  const factory: DiCellFactory = {
    createCell<S>(initial: S) {
      const cell = { read: (): S => values.get(cell) as S };
      values.set(cell, initial);
      return cell;
    },
    replace(cell, expected, next) {
      if (cell.read() !== expected) return false;
      values.set(cell, next);
      return true;
    },
    createSwap(cell, expected, next) {
      const swap = {} as PreparedCellSwap;
      swaps.set(swap, () => expect(factory.replace(cell, expected, next)).toBe(true));
      return swap;
    },
  };

  const seed = setup();
  seed.registerOwner({ descriptor, initialState: { ...state, activation: 'active' }, handleAction: vi.fn() });
  const live = createModeCatalogHost({
    sessionKind: 'headless',
    context,
    runExit: Effect.runPromiseExit,
    cellFactory: factory,
    restoreSnapshot: seed.getSnapshot(),
  });
  seed.dispose();
  const incumbent = live.registerOwner({
    descriptor: { ...descriptor, id: 'existing' },
    initialState: state,
    handleAction: vi.fn(),
  });
  const participant = live as typeof live & DiTransactionParticipant<typeof live>;
  const aborted = vi.fn();
  const restored = vi.fn();
  const listener = vi.fn();
  const discarded = vi.fn();
  vi.useFakeTimers();
  try {
    for (const commit of [false, true]) {
      const stage = participant[DI_TX_PARTICIPANT_SYMBOL](Symbol());
      const unsubscribe = stage.view.subscribe(commit ? listener : discarded);
      stage.view.subscribe(() => discarded())();
      const handle = stage.view.registerOwner({
        descriptor,
        initialState: state,
        handleAction: commit ? restored : aborted,
      });
      const prepared = stage.prepareCommit();
      await vi.runAllTimersAsync();
      incumbent.publish({ ...state, activation: commit ? 'inactive' : 'active' });
      expect(live.list().map(({ descriptor }) => descriptor.id)).toEqual(['existing']);
      expect(listener).not.toHaveBeenCalled();
      expect(discarded).not.toHaveBeenCalled();
      expect(restored).not.toHaveBeenCalled();
      if (!commit) {
        await stage.abort();
        continue;
      }
      for (const swap of prepared) swaps.get(swap)!();
      await stage.afterCommit?.();
      await vi.runAllTimersAsync();
      expect(restored).toHaveBeenCalledOnce();
      expect(listener).toHaveBeenCalledOnce();
      unsubscribe();
      handle.dispose();
      expect(listener).toHaveBeenCalledOnce();
    }
    expect(aborted).not.toHaveBeenCalled();
    expect(discarded).not.toHaveBeenCalled();
  } finally {
    live.dispose();
    vi.useRealTimers();
  }
});
