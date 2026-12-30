import { describe, expect, it, vi } from 'vitest';

import { SessionVoiceOwnership, SessionVoiceOwnershipBridge } from '../src/services/sessionVoiceOwnership';
import { VoiceOwnershipCoordinator } from '../src/services/voiceOwnershipCoordinator';
import {
  parseVoiceOwnershipCommand,
  VOICE_OWNERSHIP_PROTOCOL_VERSION,
  type VoiceOwnershipCommand,
  type VoiceOwnershipSessionSnapshot,
} from '../src/types/voiceOwnership';

function pairedTarget() {
  let now = 0;
  let state: 'active' | 'disabled' = 'disabled';
  const ownership = new SessionVoiceOwnership(undefined, undefined, () => now);
  const activateVoice = vi.fn(async () => {
    state = 'active';
  });
  const prepareActivation = vi.fn(async () => {
    now += 9_900;
  });
  const deactivateVoice = vi.fn(async () => {
    state = 'disabled';
  });
  const releaseDevice = vi.fn(async () => undefined);
  ownership.register({
    label: 'target',
    eligible: true,
    media: { releaseDevice },
    controller: {
      get state() {
        return state;
      },
      activateVoice,
      prepareActivation,
      deactivateVoice,
    },
  });
  const { leaseId, revision } = ownership.registration()!;
  let id = 0;
  const command = (
    action: VoiceOwnershipCommand['action'],
    overrides: Partial<VoiceOwnershipCommand> = {},
  ): VoiceOwnershipCommand => ({
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    action,
    commandId: String(++id),
    controllerId: 'hub',
    handoffId: 'handoff',
    activationRequestId: 'activation',
    commitMode: 'origin_commit',
    commitToken: 'token',
    leaseId,
    revision,
    transactionDeadlineMono: 90_000,
    ...overrides,
  });
  return {
    ownership,
    command,
    activateVoice,
    prepareActivation,
    deactivateVoice,
    releaseDevice,
    advance: (ms: number) => {
      now += ms;
    },
    mono: () => now,
  };
}

describe('paired ownership deadline bridge', () => {
  it('keeps provisional readiness silent and commits exactly once within a separate grace, then expires an unrenewed lease', async () => {
    const h = pairedTarget();
    expect((await h.ownership.command(h.command('prepare'))).ok).toBe(true);
    h.advance(20_000);
    expect(await h.ownership.command(h.command('activate', { transactionDeadlineMono: 30_000 }))).toMatchObject({
      ok: true,
      active: false,
    });
    expect(h.prepareActivation).toHaveBeenCalledWith(30_000);
    expect(h.activateVoice).not.toHaveBeenCalled();
    h.advance(1_999);
    const commit = h.command('commit-activation', { transactionDeadlineMono: 31_900 });
    expect(await h.ownership.command(commit)).toMatchObject({ ok: true, active: true });
    expect(h.activateVoice).toHaveBeenCalledWith(undefined, 41_899);
    expect((await h.ownership.command({ ...commit, commitToken: 'different' })).ok).toBe(false);
    h.advance(10_000);
    expect((await h.ownership.command(h.command('commit-activation'))).ok).toBe(true);
    expect(h.activateVoice).toHaveBeenCalledOnce();
    expect((await h.ownership.command(h.command('renew-activation'))).ok).toBe(true);
    h.advance(14_999);
    await h.ownership.expireReservation();
    expect(h.deactivateVoice).not.toHaveBeenCalled();
    h.advance(1);
    await h.ownership.expireReservation();
    expect(h.releaseDevice).toHaveBeenCalledOnce();
    expect((await h.ownership.command(h.command('renew-activation'))).ok).toBe(false);
  });

  it('rejects late commit, partial identity and stale fences without disturbing the successor', async () => {
    const h = pairedTarget();
    await h.ownership.command(h.command('prepare'));
    await h.ownership.command(h.command('activate'));
    h.advance(2_000);
    expect((await h.ownership.command(h.command('commit-activation'))).ok).toBe(false);
    expect(h.activateVoice).not.toHaveBeenCalled();
    expect((await h.ownership.command(h.command('fence'))).ok).toBe(true);
    const next = { handoffId: 'next', activationRequestId: 'next-request', commitToken: 'next-token' };
    for (const action of ['prepare', 'activate', 'commit-activation'] as const)
      expect((await h.ownership.command(h.command(action, next))).ok).toBe(true);
    for (const key of ['handoffId', 'activationRequestId', 'commitToken'] as const) {
      expect(parseVoiceOwnershipCommand(h.command('renew-activation', { [key]: undefined }))).toBeUndefined();
      expect((await h.ownership.command(h.command('fence', { ...next, [key]: 'stale' }))).ok).toBe(false);
    }
    expect(h.ownership.registration()?.active).toBe(true);
    expect(h.deactivateVoice).toHaveBeenCalledOnce();
  });

  it('reconciles a lost commit response without starting capture twice and renews the exact committed identity', async () => {
    const h = pairedTarget();
    let lost = false;
    let deactivateDuringRenewal = false;
    const sent: VoiceOwnershipCommand[] = [];
    const coordinator = new VoiceOwnershipCoordinator(
      {
        async send(sessionId, command) {
          expect(parseVoiceOwnershipCommand(command)).toBeDefined();
          if (sessionId === 'source')
            return {
              version: command.version,
              action: command.action,
              commandId: command.commandId,
              ok: true,
              active: false,
            };
          sent.push(command);
          const ack = await h.ownership.command(command);
          if (command.action === 'renew-activation' && deactivateDuringRenewal)
            coordinator.update(sessionId, { ...h.ownership.registration()!, active: false });
          if (command.action === 'commit-activation' && !lost) {
            lost = true;
            throw new Error('lost response');
          }
          return ack;
        },
      },
      vi.fn(),
      { now: () => 500, monotonicNow: h.mono, createId: () => globalThis.crypto.randomUUID() },
    );
    coordinator.update('source', { ...h.ownership.registration()!, leaseId: 'source', active: true });
    coordinator.update('peer/host/target', h.ownership.registration()!);
    const [target] = coordinator.catalog('source');
    expect(await coordinator.handoff('source', target!.handle, coordinator.catalogRevision(), 'handoff')).toBe(true);
    await coordinator.renewActivation();
    expect(sent.map((c) => c.action)).toEqual([
      'prepare',
      'activate',
      'readiness',
      'commit-activation',
      'commit-activation',
      'renew-activation',
    ]);
    expect(new Set(sent.map((c) => c.commitToken)).size).toBe(1);
    // A delayed renewal must not undo a newer inactive registration at the same revision.
    deactivateDuringRenewal = true;
    await coordinator.renewActivation();
    expect(coordinator.registration('peer/host/target')?.active).toBe(false);
    await coordinator.renewActivation();
    expect(sent.filter((c) => c.action === 'renew-activation')).toHaveLength(2);
    expect(h.activateVoice).toHaveBeenCalledOnce();
  });

  it('expires a committed lease even when the next heartbeat stalls', async () => {
    vi.useFakeTimers();
    const h = pairedTarget();
    let unblock!: () => void;
    const stall = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const bridge = new SessionVoiceOwnershipBridge(
      h.ownership,
      {
        async syncOwnership() {
          await stall;
          return undefined;
        },
      },
      { setTimeout, clear: clearTimeout },
    );
    try {
      for (const action of ['prepare', 'activate', 'commit-activation'] as const)
        expect((await h.ownership.command(h.command(action))).ok).toBe(true);
      bridge.start();
      await vi.advanceTimersByTimeAsync(0);
      h.advance(15_000);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(h.deactivateVoice).toHaveBeenCalledOnce();
      expect(h.releaseDevice).toHaveBeenCalledOnce();
    } finally {
      bridge.stop();
      unblock();
      vi.useRealTimers();
    }
  });

  it('heartbeats during drain without claiming a release or redelivering the pending command', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const drain = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const ownership = new SessionVoiceOwnership();
      let active = true;
      const deactivateVoice = vi.fn(async () => {
        active = false;
        await drain;
      });
      ownership.register({
        label: 'source',
        eligible: true,
        media: { releaseDevice: async () => undefined },
        controller: {
          get state() {
            return active ? 'active' : 'disabled';
          },
          activateVoice: vi.fn(),
          deactivateVoice,
        },
      });
      await ownership.command({
        version: 5,
        action: 'catalog',
        commandId: 'catalog',
        catalogRevision: 'revision',
        targets: [{ handle: 'target', order: 1, label: 'target' }],
      });
      const handoffId = ownership.handoff(1)!.requestId;
      const { leaseId, revision } = ownership.registration()!;
      const snapshots: VoiceOwnershipSessionSnapshot[] = [];
      const bridge = new SessionVoiceOwnershipBridge(
        ownership,
        {
          async syncOwnership(snapshot) {
            snapshots.push(snapshot);
            return snapshot.acknowledgement?.commandId === 'drain'
              ? undefined
              : {
                  version: 5,
                  action: 'deactivate',
                  commandId: 'drain',
                  handoffId,
                  controllerId: 'hub',
                  leaseId,
                  revision,
                };
          },
        },
        { setTimeout, clear: clearTimeout },
      );
      const pending = bridge.synchronize();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(snapshots).toHaveLength(4);
      for (const snapshot of snapshots.slice(1)) {
        expect(snapshot.registration).toMatchObject({ revision, active: true });
        expect(snapshot.acknowledgement).toBeUndefined();
      }
      finish();
      await pending;
      expect(deactivateVoice).toHaveBeenCalledOnce();
      expect(snapshots.at(-1)?.acknowledgement).toMatchObject({ ok: true, active: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
