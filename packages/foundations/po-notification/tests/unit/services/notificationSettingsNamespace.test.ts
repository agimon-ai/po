import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createNotificationSettingsNamespace } from '../../../src/services/notificationSettingsNamespace';

function fixture(available = true) {
  const one = (saved: boolean) => ({
    snapshot: () => Effect.succeed({ saved, active: saved, reloadNeeded: false }),
    set: vi.fn(async (input: unknown) => ({ ...(input as object), active: true })),
    approvalDetails: vi.fn(async () => ({ path: '/home/.po/config.yaml', current: false })),
  });
  const settings = { idleCheck: one(true), idleCard: one(false) };
  const namespace = createNotificationSettingsNamespace({
    invocation: { runExit: Effect.runPromiseExit },
    sessionId: 'help-session',
    settings: settings as never,
    assertAvailable: () => {
      if (!available) throw new Error('notificationSettings needs the current Help mode session.');
    },
  });
  return { settings, namespace };
}

type Run = Parameters<PoCodemodeNamespace['bind']>[0];
const run = (overrides: Partial<Run> = {}): Run =>
  ({
    sessionId: 'help-session',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: () => {},
    ...overrides,
  }) as Run;
const members = (namespace: PoCodemodeNamespace, overrides?: Partial<Run>) =>
  namespace.bind(run(overrides)) as Record<string, (input?: unknown) => Promise<unknown>>;

describe('notificationSettings namespace', () => {
  it('reads freely and returns detached JSON', async () => {
    const { namespace } = fixture();
    const view = await members(namespace).read!();
    expect(view).toEqual({
      idleCheck: { saved: true, active: true, reloadNeeded: false },
      idleCard: { saved: false, active: false, reloadNeeded: false },
    });
  });

  it('writes only for the main agent with an approved call', async () => {
    const { namespace, settings } = fixture();
    await expect(members(namespace).set!({ scope: 'host', idleCheck: true })).rejects.toThrow(/approval/);
    await expect(
      members(namespace, { caller: 'child', approvedCall: { approvalId: 'a' } }).set!({
        scope: 'host',
        idleCheck: true,
      }),
    ).rejects.toThrow(/main agent/);
    expect(settings.idleCheck.set).not.toHaveBeenCalled();

    await members(namespace, { approvedCall: { approvalId: 'a' } }).set!({ scope: 'host', idleCheck: true });
    expect(settings.idleCheck.set).toHaveBeenCalledWith({ scope: 'host', idleCheck: true });
    await members(namespace, { approvedCall: { approvalId: 'a' } }).set!({ scope: 'host', idleCard: true });
    expect(settings.idleCard.set).toHaveBeenCalledWith({ scope: 'host', idleCard: true });
    expect(settings.idleCheck.set).toHaveBeenCalledOnce();
  });

  it('refuses another session and a closed Help mode', async () => {
    expect(() => fixture().namespace.bind(run({ sessionId: 'other' }))).toThrow(/another session/);
    await expect(members(fixture(false).namespace).read!()).rejects.toThrow(/Help mode/);
  });

  it('asks the person with the file, current and next value', async () => {
    const { namespace } = fixture();
    const policy = namespace.approval!['set']!;
    const [resolved] = await policy.resolve!([{ scope: 'host', idleCheck: true }]);
    const card = await policy.describe!(resolved);
    expect(policy.requirement).toBe('human');
    expect(card.details).toEqual([
      { label: 'File', value: '/home/.po/config.yaml' },
      { label: 'Now', value: 'off' },
      { label: 'Afterwards', value: 'on' },
    ]);
    await expect(policy.resolve!([{ scope: 'host', idleCheck: 'yes' }])).rejects.toThrow(/idleCheck/);
    const [cardChange] = await policy.resolve!([{ scope: 'host', idleCard: true }]);
    expect((await policy.describe!(cardChange)).title).toBe('Change idle feedback cards (host)');
  });

  it('reads and writes alerts.{approvals,input,finished} separately from idleCheck/idleCard', async () => {
    const one = (saved: boolean) => ({
      snapshot: () => Effect.succeed({ saved, active: saved, reloadNeeded: false }),
      set: vi.fn(async (input: unknown) => ({ ...(input as object), active: true })),
      approvalDetails: vi.fn(async () => ({ path: '/repo/.po/config.yaml', current: true })),
    });
    const settings = {
      idleCheck: one(false),
      idleCard: one(false),
      alerts: { approvals: one(true), input: one(true), finished: one(false) },
    };
    const namespace = createNotificationSettingsNamespace({
      invocation: { runExit: Effect.runPromiseExit },
      sessionId: 'help-session',
      settings: settings as never,
      assertAvailable: () => {},
    });
    const view = await members(namespace).read!();
    expect(view).toMatchObject({
      alerts: {
        approvals: { saved: true },
        input: { saved: true },
        finished: { saved: false },
      },
    });
    await members(namespace, { approvedCall: { approvalId: 'a' } }).set!({
      scope: 'workspace',
      alerts: { finished: true },
    });
    expect(settings.alerts.finished.set).toHaveBeenCalledWith({
      scope: 'workspace',
      alerts: { finished: true },
    });
  });
});
