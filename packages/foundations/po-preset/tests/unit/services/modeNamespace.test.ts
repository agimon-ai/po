import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { PoProtocolError } from '@agimon-ai/po-core/protocol';
import type { ModeActionRequest, ModeDescriptor, ModeRecord } from '@agimon-ai/po-mode/mode';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createModeNamespace } from '../../../src/services/modeNamespace';

type Bound = {
  list(): Promise<{ id: string; active: boolean; approvable: boolean; unavailableReason?: string }[]>;
  enable(input: unknown): Promise<{ id: string; active: boolean; switchId?: string }>;
  disable(input: unknown): Promise<{ id: string; active: boolean }>;
};

const descriptor = (id: string, extra: Partial<ModeDescriptor> = {}): ModeDescriptor => ({
  source: '@agimon-ai/po-' + id,
  id,
  label: id,
  description: id + ' mode',
  order: 1,
  actions: [
    { id: 'activate', label: 'Activate', description: 'On', contexts: ['headless'], parameters: [] },
    { id: 'deactivate', label: 'Deactivate', description: 'Off', contexts: ['headless'], parameters: [] },
  ],
  ...extra,
});

const record = (mode: ModeDescriptor, active = false, generation: string = crypto.randomUUID()): ModeRecord => ({
  descriptor: mode,
  state: {
    activation: active ? 'active' : 'inactive',
    condition: 'ready',
    actions: [
      { id: 'activate', enabled: !active },
      { id: 'deactivate', enabled: active },
    ],
  },
  ownerGeneration: generation,
  registrationId: generation,
  stateRevision: 0,
});

function harness(records: ModeRecord[], registrationWaitMs = 50) {
  const state = { records };
  const listeners = new Set<() => void>();
  const invoke = vi.fn(async (request: ModeActionRequest) => {
    const current = state.records.find((item) => item.registrationId === request.mode.registrationId);
    if (!current) throw new PoProtocolError({ code: 'MODE_STALE_REGISTRATION', message: 'stale' });
    const next = record(current.descriptor, request.actionId === 'activate', current.registrationId);
    state.records = state.records.map((item) => (item === current ? next : item));
    return { operationId: request.operationId, catalogRevision: 1, mode: next };
  });
  const catalog = {
    list: () => state.records,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    invoke,
  };
  const namespace = createModeNamespace({
    invocation: { runExit: Effect.runPromiseExit },
    sessionId: 's1',
    catalog,
    registrationWaitMs,
  });
  const bind = (run: Partial<PoCodemodeRun> = {}) =>
    namespace.bind!({
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
      ...run,
    } as PoCodemodeRun) as Bound;
  const policy = namespace.approval!['enable']!;
  const emit = () => listeners.forEach((listener) => listener());
  return { state, invoke, bind, policy, emit };
}

const help = () => descriptor('help', { agentRequestable: true, activationSummary: 'Writes still ask.' });

describe('modes namespace', () => {
  it('lists modes with approvability', async () => {
    const { bind } = harness([record(help()), record(descriptor('computer-use'))]);
    const list = await bind().list();
    expect(list[0]).toMatchObject({ id: 'help', approvable: true, active: false });
    expect(list[1]).toMatchObject({ id: 'computer-use', approvable: false });
    expect(list[1]?.unavailableReason).toBeDefined();
  });

  it('pins a durable digest and shows the card', async () => {
    const { policy } = harness([record(help())]);
    const [pinned] = await policy.resolve!([{ id: 'help', reason: 'Need diagnostics.' }]);
    expect(pinned).toMatchObject({ id: 'help', source: '@agimon-ai/po-help', actionId: 'activate' });
    expect(JSON.stringify(pinned)).not.toMatch(/registrationId|ownerGeneration/);
    const card = await policy.describe(pinned);
    expect(card.details?.map(({ value }) => value)).toEqual(
      expect.arrayContaining(['Writes still ask.', 'Need diagnostics.', 'This session only']),
    );
    expect(policy.conflictKey).toBeTypeOf('function');
  });

  it('shows the complete arguments in the card body when the preview is cut or carries a Definition of Done', async () => {
    const { policy } = harness([record(help())]);
    const objective = 'Ship the importer. ' + 'x'.repeat(400);
    const definitionOfDone = 'All importer tests pass\nQuoted rows import intact';
    const card = await policy.describe({ id: 'help', reason: 'r', arguments: { objective, definitionOfDone } });
    const preview = card.details?.find((item) => item.label === 'Arguments')?.value ?? '';
    expect(preview.length).toBeLessThanOrEqual(300);
    expect(card.content).toContain(objective);
    expect(card.content).toContain('definitionOfDone:\nAll importer tests pass\nQuoted rows import intact');
    const short = await policy.describe({ id: 'help', reason: 'r', arguments: { definitionOfDone: 'One check' } });
    expect(short.content).toContain('definitionOfDone: One check');
    const plain = await policy.describe({ id: 'help', reason: 'r', arguments: { flavor: 'quick' } });
    expect(plain.content).toBeUndefined();
  });

  it('refuses computer-use and skips approval when active', async () => {
    const { policy } = harness([record(descriptor('computer-use')), record(help(), true)]);
    await expect(policy.resolve!([{ id: 'computer-use', reason: 'x' }])).rejects.toThrow();
    expect(await policy.applies!({ id: 'help', reason: 'x' })).toBe(false);
  });

  it('replays after restart with fresh registration ids', async () => {
    const h = harness([record(help())]);
    const [pinned] = await h.policy.resolve!([{ id: 'help', reason: 'x' }]);
    h.state.records = [];
    const run = h.bind().enable(pinned);
    setTimeout(() => {
      h.state.records = [record(help())];
      h.emit();
    }, 10);
    await expect(run).resolves.toMatchObject({ id: 'help', active: true });
    expect(h.invoke).toHaveBeenCalledOnce();
  });

  it('fails clearly when the owner does not register in time', async () => {
    const h = harness([record(help())]);
    const [pinned] = await h.policy.resolve!([{ id: 'help', reason: 'x' }]);
    h.state.records = [];
    await expect(h.bind().enable(pinned)).rejects.toThrow(/Ask again/);
  });

  it('treats already active as a no-op', async () => {
    const h = harness([record(help())]);
    const [pinned] = await h.policy.resolve!([{ id: 'help', reason: 'x' }]);
    h.state.records = [record(help(), true)];
    await expect(h.bind().enable(pinned)).resolves.toEqual({ id: 'help', active: true });
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('reports a pending switch id', async () => {
    const h = harness([record(help())]);
    const [pinned] = await h.policy.resolve!([{ id: 'help', reason: 'x' }]);
    h.invoke.mockImplementationOnce(async (request) => ({
      operationId: request.operationId,
      catalogRevision: 1,
      switchId: 'sw1',
      mode: h.state.records[0]!,
    }));
    await expect(h.bind().enable(pinned)).resolves.toMatchObject({ active: false, switchId: 'sw1' });
  });

  it('fails closed on protocol errors and digest drift', async () => {
    const h = harness([record(help())]);
    const [pinned] = await h.policy.resolve!([{ id: 'help', reason: 'x' }]);
    h.invoke.mockRejectedValueOnce(new PoProtocolError({ code: 'MODE_BUSY', message: 'busy' }));
    await expect(h.bind().enable(pinned)).rejects.toThrow(/did not turn on/);
    h.state.records = [record({ ...help(), description: 'changed' })];
    await expect(h.bind().enable(pinned)).rejects.toThrow(/changed/);
  });

  it('refuses children and unapproved calls', async () => {
    const h = harness([record(help())]);
    const [pinned] = await h.policy.resolve!([{ id: 'help', reason: 'x' }]);
    await expect(h.bind({ caller: 'child' }).enable(pinned)).rejects.toThrow(/main agent/);
    await expect(h.bind().enable({ id: 'help', reason: 'x' })).rejects.toThrow(/never approved/);
  });

  it('asks before the agent turns Computer Use off, and for no other mode', async () => {
    const h = harness([record(descriptor('computer-use'), true), record(help(), true)]);
    const policy = createModeNamespace({
      invocation: { runExit: Effect.runPromiseExit },
      sessionId: 's1',
      catalog: { list: () => h.state.records, subscribe: () => () => undefined, invoke: h.invoke },
    }).approval!.disable!;
    expect(policy.requirement).toBe('human');
    expect(await policy.applies!({ id: 'computer-use' })).toBe(true);
    expect(await policy.applies!({ id: 'help' })).toBe(false);
    h.state.records = [record(descriptor('computer-use'))];
    expect(await policy.applies!({ id: 'computer-use' })).toBe(false);
  });

  it('disables without approval', async () => {
    const h = harness([record(help(), true)]);
    await expect(h.bind().disable({ id: 'help' })).resolves.toEqual({ id: 'help', active: false });
    expect(h.invoke.mock.calls[0]?.[0].actionId).toBe('deactivate');
  });
});
