import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import { describe, expect, it, vi } from 'vitest';

import { voiceOwnershipState } from '../src/models/voiceMode';
import {
  SessionVoiceOwnership,
  SessionVoiceOwnershipBridge,
  voiceOwnershipLabel,
} from '../src/services/sessionVoiceOwnership';
import { VoiceOwnershipCoordinator } from '../src/services/voiceOwnershipCoordinator';
import type { VoiceState } from '../src/types';
import { VOICE_MEDIA_PROTOCOL_VERSION, VOICE_MEDIA_ROUTES } from '../src/types/clientMedia';
import {
  VOICE_OWNERSHIP_COMMAND_TIMEOUT_MS,
  VOICE_OWNERSHIP_PROTOCOL_VERSION,
  VOICE_OWNERSHIP_ROUTES,
  parseBrowserVoiceOwnershipPayload,
  parseVoiceOwnershipAcknowledgement,
  parseVoiceOwnershipActivationRequest,
  parseVoiceOwnershipCommand,
  parseVoiceOwnershipHandoffRequest,
  parseVoiceOwnershipRegistration,
  parseVoiceOwnershipTargets,
  type VoiceOwnershipAcknowledgement,
  type VoiceOwnershipCommand,
  type VoiceOwnershipRegistration,
  type VoiceOwnershipSessionSnapshot,
} from '../src/types/voiceOwnership';
import { createTestVoiceMediaApi as createVoiceMediaApi } from './support';

function registration(leaseId: string, label: string, active: boolean): VoiceOwnershipRegistration {
  return {
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    leaseId,
    revision: 1,
    label,
    eligible: true,
    active,
  };
}

function acknowledgement(command: VoiceOwnershipCommand, active: boolean, ok = true): VoiceOwnershipAcknowledgement {
  return {
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    commandId: command.commandId,
    action: command.action,
    ok,
    active,
    ...(ok ? {} : { error: 'rejected' }),
  };
}

function command(commandId: string, action: VoiceOwnershipCommand['action']): VoiceOwnershipCommand {
  return { version: VOICE_OWNERSHIP_PROTOCOL_VERSION, commandId, action };
}

describe('voice ownership protocol', () => {
  it('allows ownership commands to outlive the bounded worker startup', () => {
    expect(VOICE_OWNERSHIP_COMMAND_TIMEOUT_MS).toBe(30_000);
  });

  it('validates the server-owned wire shapes strictly', () => {
    expect(parseVoiceOwnershipRegistration(registration('lease-a', 'Session A', true))).toBeDefined();
    expect(
      parseVoiceOwnershipRegistration({ ...registration('lease-a', 'Session A', true), deviceId: 'device-a' })
        ?.deviceId,
    ).toBe('device-a');
    expect(
      parseVoiceOwnershipRegistration({ ...registration('lease-a', 'Session A', true), browser: true }),
    ).toBeUndefined();

    const targets = [{ handle: 'opaque-target', label: 'Session B', order: 1 }];
    expect(parseVoiceOwnershipTargets(targets)).toEqual(targets);
    expect(parseVoiceOwnershipTargets([...targets, { ...targets[0], label: 'duplicate' }])).toBeUndefined();

    expect(
      parseVoiceOwnershipCommand({
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: 'catalog-1',
        action: 'catalog',
        targets,
        catalogRevision: 'catalog-1',
      }),
    ).toBeDefined();
    expect(
      parseVoiceOwnershipCommand({
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: 'activate-1',
        action: 'activate',
        targets,
      }),
    ).toBeUndefined();

    expect(
      parseVoiceOwnershipAcknowledgement({
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: 'activate-1',
        action: 'activate',
        ok: true,
        active: true,
      }),
    ).toBeDefined();
    expect(
      parseVoiceOwnershipActivationRequest({
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        requestId: 'request-1',
      }),
    ).toBeDefined();
    expect(
      parseVoiceOwnershipHandoffRequest({
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        requestId: 'request-2',
        handle: 'opaque-target',
        catalogRevision: 'catalog-1',
      }),
    ).toBeDefined();

    expect(
      parseBrowserVoiceOwnershipPayload({
        type: 'browser-media-session',
        deviceId: 'device-a',
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        activeSessionId: 'session-a',
      }),
    ).toBeDefined();
    expect(
      parseBrowserVoiceOwnershipPayload({
        type: 'browser-media-session',
        deviceId: 'device-a',
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        activeSessionId: 'peer/work-host/voice-session',
      }),
    ).toBeDefined();
    expect(
      parseBrowserVoiceOwnershipPayload({
        type: 'browser-media-session',
        deviceId: 'device-a',
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        activeSessionId: 'session-a',
        acknowledgement: true,
      }),
    ).toBeUndefined();
  });

  it('rejects every invalid protocol field at the boundary', () => {
    const validRegistration = registration('lease-a', 'Session A', true);
    for (const invalid of [
      null,
      [],
      { ...validRegistration, extra: true },
      { ...validRegistration, version: 1 },
      { ...validRegistration, leaseId: '' },
      { ...validRegistration, leaseId: 'bad lease' },
      { ...validRegistration, revision: -1 },
      { ...validRegistration, revision: 1.5 },
      { ...validRegistration, label: '' },
      { ...validRegistration, label: 'x'.repeat(81) },
      { ...validRegistration, eligible: 'yes' },
      { ...validRegistration, active: 1 },
      { ...validRegistration, deviceId: '' },
      { ...validRegistration, deviceId: 'bad device' },
      { ...validRegistration, deviceId: 'x'.repeat(65) },
    ])
      expect(parseVoiceOwnershipRegistration(invalid)).toBeUndefined();

    const validTarget = { handle: 'target-a', label: 'Target A', order: 1 };
    for (const invalid of [
      null,
      {},
      Array.from({ length: 33 }, (_, index) => ({
        handle: `target-${String(index)}`,
        label: `Target ${String(index)}`,
        order: index + 1,
      })),
      [null],
      [{ ...validTarget, extra: true }],
      [{ ...validTarget, handle: '' }],
      [{ ...validTarget, label: '' }],
      [{ ...validTarget, label: 'x'.repeat(81) }],
      [{ ...validTarget, order: 1.5 }],
      [{ ...validTarget, order: 0 }],
      [{ ...validTarget, order: 10_001 }],
      [validTarget, { handle: 'target-b', label: 'Target B', order: 1 }],
    ])
      expect(parseVoiceOwnershipTargets(invalid)).toBeUndefined();

    const validCommand = command('command-a', 'activate');
    for (const invalid of [
      null,
      [],
      { ...validCommand, extra: true },
      { ...validCommand, version: 1 },
      { ...validCommand, commandId: '' },
      { ...validCommand, commandId: 'bad command' },
      { ...validCommand, action: 'start' },
      {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: 'catalog-a',
        action: 'catalog',
      },
      { ...validCommand, targets: [validTarget] },
    ])
      expect(parseVoiceOwnershipCommand(invalid)).toBeUndefined();

    const validAcknowledgement = acknowledgement(validCommand, true);
    for (const invalid of [
      null,
      [],
      { ...validAcknowledgement, extra: true },
      { ...validAcknowledgement, version: 1 },
      { ...validAcknowledgement, commandId: '' },
      { ...validAcknowledgement, action: 'start' },
      { ...validAcknowledgement, ok: 'yes' },
      { ...validAcknowledgement, active: 1 },
      { ...validAcknowledgement, error: 1 },
      { ...validAcknowledgement, error: 'x'.repeat(301) },
    ])
      expect(parseVoiceOwnershipAcknowledgement(invalid)).toBeUndefined();

    const activation = { version: VOICE_OWNERSHIP_PROTOCOL_VERSION, requestId: 'request-a' };
    for (const invalid of [
      null,
      [],
      { ...activation, extra: true },
      { ...activation, version: 1 },
      { ...activation, requestId: '' },
    ])
      expect(parseVoiceOwnershipActivationRequest(invalid)).toBeUndefined();

    const handoff = { ...activation, handle: 'target-a' };
    for (const invalid of [
      null,
      [],
      { ...handoff, extra: true },
      { ...handoff, version: 1 },
      { ...handoff, requestId: '' },
      { ...handoff, handle: '' },
    ])
      expect(parseVoiceOwnershipHandoffRequest(invalid)).toBeUndefined();

    const browser = {
      type: 'browser-media-session',
      deviceId: 'device-a',
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      activeSessionId: null,
    };
    for (const invalid of [
      null,
      [],
      { ...browser, extra: true },
      { ...browser, type: 'browser-media-command' },
      { ...browser, version: 1 },
      { ...browser, deviceId: undefined },
      { ...browser, deviceId: 'bad device' },
      { ...browser, deviceId: 'x'.repeat(65) },
      { ...browser, activeSessionId: '' },
      { ...browser, activeSessionId: 'bad session' },
    ])
      expect(parseBrowserVoiceOwnershipPayload(invalid)).toBeUndefined();
  });
});

describe('SessionVoiceOwnership', () => {
  it('derives a bounded session label from a working directory', () => {
    expect(voiceOwnershipLabel('/workspace/project/')).toBe('project');
    expect(voiceOwnershipLabel('/')).toBe('Voice session');
  });

  it('publishes manual capture as the selected browser media session until transcription settles', async () => {
    let manualState: VoiceState = 'idle';
    const selections: Array<string | null> = [];
    const coordinator = new VoiceOwnershipCoordinator(
      {
        send: async () => {
          throw new Error('No ownership command was expected.');
        },
      },
      (payload) => selections.push(payload.activeSessionId),
      { now: () => 0, createId: () => 'unused-command' },
    );
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Manual session',
      eligible: true,
      controller: {
        get state() {
          return voiceOwnershipState(manualState, 'disabled');
        },
        activateVoice: async () => undefined,
        deactivateVoice: async () => undefined,
      },
    });
    const bridge = new SessionVoiceOwnershipBridge(
      ownership,
      {
        syncOwnership: async (snapshot) => {
          if (snapshot.registration !== undefined) coordinator.update('manual-session', snapshot.registration);
          return undefined;
        },
      },
      { setTimeout, clear: clearTimeout },
      250,
    );

    await bridge.synchronize();
    expect(coordinator.payload().activeSessionId).toBeNull();
    manualState = 'recording';
    await bridge.synchronize();
    expect(coordinator.payload().activeSessionId).toBe('manual-session');
    manualState = 'transcribing';
    await bridge.synchronize();
    expect(coordinator.payload().activeSessionId).toBe('manual-session');
    manualState = 'idle';
    await bridge.synchronize();

    expect(coordinator.payload().activeSessionId).toBeNull();
    expect(selections).toEqual(['manual-session', null]);
  });

  it('expires held obligations at one fixed deadline and fences stale source deactivation', async () => {
    let now = 500;
    let held = 1;
    const ownership = new SessionVoiceOwnership(
      () => held,
      () => now,
    );
    const deactivateVoice = vi.fn();
    ownership.register({
      label: 'source',
      eligible: true,
      controller: { state: 'active', activateVoice: vi.fn(), deactivateVoice },
    });
    await ownership.command({
      ...command('catalog', 'catalog'),
      catalogRevision: 'cat',
      targets: [{ order: 1, handle: 'destination', label: 'Target' }],
    });
    const request = ownership.handoff(1)!;
    const registration = ownership.registration()!;
    const staged = {
      ...command('deactivate', 'deactivate'),
      handoffId: request.requestId,
      controllerId: 'hub',
      leaseId: registration.leaseId,
      revision: registration.revision,
    };
    expect(ownership.syncSnapshot().pendingTransfer).toMatchObject({ request, heldCount: 1, phase: 'waiting' });
    expect((await ownership.command(staged)).ok).toBe(false);
    now = request.deadlineMs!;
    held = 0;
    expect(ownership.syncSnapshot().pendingTransfer?.phase).toBe('expired');
    expect(ownership.syncSnapshot().handoff).toBeUndefined();
    expect((await ownership.command({ ...staged, commandId: 'late' })).ok).toBe(false);
    expect(deactivateVoice).not.toHaveBeenCalled();
  });

  it('owns activation, catalog, and handoff state for one session', async () => {
    let state: 'disabled' | 'active' = 'disabled';
    const activateVoice = vi.fn(async () => {
      state = 'active';
    });
    const deactivateVoice = vi.fn(async () => {
      state = 'disabled';
    });
    const ownership = new SessionVoiceOwnership();
    const dispose = ownership.register({
      media: { releaseDevice: async () => undefined },
      label: 'Owner',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice,
        deactivateVoice,
      },
    });

    const activation = ownership.requestActivation();
    expect(activation).toBeDefined();
    const catalog: VoiceOwnershipCommand = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: 'catalog-1',
      action: 'catalog',
      targets: [{ handle: 'target-handle', label: 'Target', order: 1 }],
      catalogRevision: 'catalog-1',
    };
    await expect(ownership.command(catalog)).resolves.toMatchObject({ ok: true, active: false });
    expect(ownership.snapshot().targets).toEqual(catalog.targets);

    const activate = { ...command('activate-1', 'activate'), activationRequestId: activation!.requestId };
    await expect(ownership.command(activate)).resolves.toMatchObject({ ok: true, active: true });
    await expect(ownership.command(activate)).resolves.toMatchObject({ ok: true, active: true });
    expect(activateVoice).toHaveBeenCalledOnce();
    expect(ownership.snapshot().activation).toBeUndefined();

    const handoff = ownership.handoff(1);
    expect(handoff).toMatchObject({ handle: 'target-handle' });
    const deactivate = command('deactivate-1', 'deactivate');
    await expect(ownership.command(deactivate)).resolves.toMatchObject({ ok: true, active: false });
    expect(deactivateVoice).toHaveBeenCalledOnce();
    expect(ownership.snapshot().handoff).toBeUndefined();

    dispose();
    expect(ownership.snapshot().registration).toBeUndefined();
  });

  it('reports controller failures without claiming the requested state', async () => {
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Owner',
      eligible: true,
      controller: {
        state: 'disabled',
        activateVoice: async () => {
          throw new Error('capture unavailable');
        },
        deactivateVoice: async () => undefined,
      },
    });

    await expect(ownership.command(command('activate-failure', 'activate'))).resolves.toMatchObject({
      ok: false,
      active: false,
      error: 'capture unavailable',
    });

    const inactive = new SessionVoiceOwnership();
    inactive.register({
      label: 'Inactive owner',
      eligible: true,
      controller: {
        state: 'disabled',
        activationError: 'Voice worker initialization failed.',
        activateVoice: async () => undefined,
        deactivateVoice: async () => undefined,
      },
    });
    await expect(inactive.command(command('inactive-failure', 'activate'))).resolves.toMatchObject({
      ok: false,
      active: false,
      error: 'Voice worker initialization failed.',
    });
  });

  it('does not acknowledge ownership until autonomous media capture is active', async () => {
    let state: 'disabled' | 'starting' | 'active' = 'disabled';
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Owner',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => {
          state = 'starting';
        },
        deactivateVoice: async () => {
          state = 'disabled';
        },
      },
    });

    await expect(ownership.command(command('starting-activation', 'activate'))).resolves.toMatchObject({
      ok: false,
      active: false,
      error: 'Autonomous voice did not activate.',
    });
    expect(ownership.registration()).toMatchObject({ active: false });
  });

  it('reserves prepared targets by controller and fences tentative activation', async () => {
    let state: 'disabled' | 'starting' | 'active' = 'disabled';
    const deactivateVoice = vi.fn(async () => {
      state = 'disabled';
    });
    const ownership = new SessionVoiceOwnership();
    const dispose = ownership.register({
      media: { releaseDevice: async () => undefined },
      label: 'Target',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => {
          state = 'starting';
        },
        deactivateVoice,
      },
    });
    const registration = ownership.registration()!;
    const staged = (
      commandId: string,
      action: VoiceOwnershipCommand['action'],
      controllerId = 'controller-a',
    ): VoiceOwnershipCommand => ({
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId,
      action,
      handoffId: 'handoff-a',
      controllerId,
      leaseId: registration.leaseId,
      revision: registration.revision,
    });

    await expect(ownership.command(staged('prepare-a', 'prepare'))).resolves.toMatchObject({ ok: true });
    await expect(ownership.command(staged('prepare-b', 'prepare', 'controller-b'))).resolves.toMatchObject({
      ok: false,
      error: 'Voice target is reserved by another controller.',
    });
    await expect(ownership.command(staged('activate-a', 'activate'))).resolves.toMatchObject({
      ok: false,
      active: false,
    });
    await expect(ownership.command(staged('fence-a', 'fence'))).resolves.toMatchObject({ ok: true, active: false });
    expect(deactivateVoice).toHaveBeenCalledOnce();
    expect(Object.keys(staged('shape-check', 'prepare'))).not.toContain('context');
    dispose();
  });

  it('rejects deactivation without terminal release confirmation', async () => {
    const ownership = new SessionVoiceOwnership();
    const releaseDevice = vi.fn().mockRejectedValue(new Error('Device release failed.'));
    ownership.register({
      label: 'Owner',
      eligible: true,
      media: { releaseDevice },
      controller: { state: 'disabled', activateVoice: vi.fn(), deactivateVoice: async () => undefined },
    });
    await expect(ownership.command(command('release', 'deactivate'))).resolves.toMatchObject({
      ok: false,
      error: 'Device release failed.',
    });
  });

  it('rejects deactivation while autonomous media capture is still draining', async () => {
    let state: 'active' | 'draining' = 'active';
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      media: { releaseDevice: async () => undefined },
      label: 'Owner',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => undefined,
        deactivateVoice: async () => {
          state = 'draining';
        },
      },
    });

    await expect(ownership.command(command('draining-deactivation', 'deactivate'))).resolves.toMatchObject({
      ok: false,
      active: false,
    });
    expect(ownership.registration()).toMatchObject({ active: false });
  });

  it('synchronizes server commands until the host queue is empty', async () => {
    let state: 'disabled' | 'active' = 'disabled';
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Owner',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => {
          state = 'active';
        },
        deactivateVoice: async () => {
          state = 'disabled';
        },
      },
    });
    const queued: VoiceOwnershipCommand[] = [
      {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: 'catalog-bridge',
        action: 'catalog',
        targets: [{ handle: 'target', label: 'Target', order: 1 }],
        catalogRevision: 'catalog-bridge',
      },
      command('activate-bridge', 'activate'),
    ];
    const snapshots: VoiceOwnershipSessionSnapshot[] = [];
    const host = {
      async syncOwnership(snapshot: VoiceOwnershipSessionSnapshot) {
        snapshots.push(snapshot);
        const current = queued[0];
        if (
          current !== undefined &&
          snapshot.acknowledgement?.commandId === current.commandId &&
          snapshot.acknowledgement.action === current.action
        )
          queued.shift();
        return queued[0];
      },
    };
    const bridge = new SessionVoiceOwnershipBridge(ownership, host, { setTimeout, clear: clearTimeout }, 250);

    await bridge.synchronize();
    expect(state).toBe('active');
    expect(ownership.snapshot().targets).toHaveLength(1);
    expect(snapshots.at(-1)?.acknowledgement).toMatchObject({ commandId: 'activate-bridge', ok: true });
  });

  it('handles absent, replaced, and dynamically labelled runtime bindings', async () => {
    const ownership = new SessionVoiceOwnership();
    expect(ownership.registration()).toBeUndefined();
    expect(ownership.requestActivation()).toBeUndefined();
    expect(ownership.handoff(1)).toBeUndefined();
    await expect(ownership.command(command('missing-runtime', 'activate'))).resolves.toMatchObject({
      ok: false,
      active: false,
      error: 'Voice runtime is unavailable.',
    });

    let state: 'disabled' | 'active' = 'disabled';
    let label: 'empty' | 'throw' | 'named' = 'empty';
    const labelSource = (): string => {
      if (label === 'throw') throw new Error('name unavailable');
      return label === 'named' ? 'Named session' : '   ';
    };
    const firstDispose = ownership.register({
      label: labelSource,
      eligible: false,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => {
          state = 'active';
        },
        deactivateVoice: async () => {
          state = 'disabled';
        },
      },
    });
    expect(ownership.registration()).toMatchObject({ label: 'Voice session', revision: 1 });
    expect(ownership.requestActivation()).toBeUndefined();
    label = 'throw';
    expect(ownership.registration()).toMatchObject({ label: 'Voice session', revision: 1 });
    label = 'named';
    state = 'active';
    expect(ownership.registration()).toMatchObject({ label: 'Named session', revision: 2, active: true });

    const secondDispose = ownership.register({
      label: 'Replacement',
      eligible: true,
      controller: {
        state: 'disabled',
        activateVoice: async () => undefined,
        deactivateVoice: async () => undefined,
      },
    });
    firstDispose();
    expect(ownership.registration()?.label).toBe('Replacement');
    secondDispose();
  });

  it('clears requests explicitly and rejects invalid state transitions', async () => {
    let state: 'disabled' | 'active' = 'disabled';
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Owner',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => undefined,
        deactivateVoice: async () => undefined,
      },
    });
    const activation = ownership.requestActivation()!;
    ownership.clearActivationRequest('different');
    expect(ownership.snapshot().activation).toEqual(activation);
    ownership.clearActivationRequest(activation.requestId);
    expect(ownership.snapshot().activation).toBeUndefined();

    await expect(ownership.command(command('inactive-activate', 'activate'))).resolves.toMatchObject({ ok: false });
    state = 'active';
    expect(ownership.requestActivation()).toBeUndefined();
    expect(ownership.handoff(1)).toBeUndefined();
    await ownership.command({
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: 'catalog-requests',
      action: 'catalog',
      targets: [{ handle: 'target', label: 'Target', order: 1 }],
      catalogRevision: 'catalog-requests',
    });
    const handoff = ownership.handoff(1, 'catalog-requests')!;
    ownership.clearHandoffRequest('different');
    expect(ownership.snapshot().handoff).toEqual(handoff);
    ownership.clearHandoffRequest(handoff.requestId);
    expect(ownership.snapshot().handoff).toBeUndefined();
    expect(ownership.handoff(1, 'catalog-requests')).toBeDefined();
    state = 'disabled';
    expect(ownership.snapshot().handoff).toBeUndefined();
    state = 'active';
    expect(ownership.snapshot().handoff).toBeUndefined();
    const reused = command('reused-command', 'activate');
    await ownership.command(reused);
    await expect(ownership.command(command('reused-command', 'deactivate'))).resolves.toMatchObject({
      ok: false,
      error: 'Voice ownership command id was reused.',
    });
    await expect(ownership.command(command('stuck-deactivate', 'deactivate'))).resolves.toMatchObject({ ok: false });
    await ownership.command({
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: 'empty-catalog',
      action: 'catalog',
      catalogRevision: 'catalog-empty',
    });
    expect(ownership.snapshot().targets).toEqual([]);
  });

  it('invalidates a handoff synchronously across stop and reactivation without an ownership poll', async () => {
    let state: 'active' | 'disabled' = 'active';
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Owner',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => {
          state = 'active';
        },
        deactivateVoice: async () => {
          state = 'disabled';
        },
      },
    });
    await ownership.command({
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: 'catalog-stop',
      action: 'catalog',
      targets: [{ handle: 'target', label: 'Target', order: 1 }],
      catalogRevision: 'catalog-stop',
    });
    expect(ownership.handoff(1)?.handle).toBe('target');
    ownership.cancelPending(); // Stop revokes authority before awaiting worker teardown.
    state = 'disabled';
    state = 'active'; // A new activation occurs before another snapshot is published.
    expect(ownership.snapshot().handoff).toBeUndefined();
  });

  it('normalizes non-Error controller failures', async () => {
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Owner',
      eligible: true,
      controller: {
        state: 'disabled',
        activateVoice: vi.fn().mockRejectedValue('capture unavailable'),
        deactivateVoice: async () => undefined,
      },
    });
    await expect(ownership.command(command('non-error', 'activate'))).resolves.toMatchObject({
      ok: false,
      error: 'Voice ownership command failed.',
    });
  });

  it('starts, coalesces, stops, and bounds bridge synchronization', async () => {
    const ownership = new SessionVoiceOwnership();
    const callbacks: Array<() => void> = [];
    const clear = vi.fn();
    const setTimer = vi.fn((callback: () => void) => {
      callbacks.push(callback);
      return {} as ReturnType<typeof setTimeout>;
    });
    const bridge = new SessionVoiceOwnershipBridge(
      ownership,
      { syncOwnership: async () => undefined },
      { setTimeout: setTimer, clear },
    );
    bridge.start();
    bridge.start();
    expect(setTimer).toHaveBeenCalledOnce();
    bridge.stop();
    bridge.stop();
    expect(clear).toHaveBeenCalledOnce();

    let release!: (value: VoiceOwnershipCommand | undefined) => void;
    const pending = new Promise<VoiceOwnershipCommand | undefined>((resolve) => {
      release = resolve;
    });
    const coalescing = new SessionVoiceOwnershipBridge(
      ownership,
      { syncOwnership: () => pending },
      { setTimeout, clear: clearTimeout },
    );
    const first = coalescing.synchronize();
    expect(coalescing.synchronize()).toBe(first);
    release(undefined);
    await first;

    const repeating = command('repeat-catalog', 'catalog');
    const bounded = new SessionVoiceOwnershipBridge(
      ownership,
      { syncOwnership: async () => repeating },
      { setTimeout, clear: clearTimeout },
    );
    await expect(bounded.synchronize()).rejects.toThrow('synchronization limit exceeded');
  });
  it('drops an old heartbeat command after stop and restart without cancelling the new poll', async () => {
    vi.useFakeTimers();
    const ownership = new SessionVoiceOwnership();
    const activateVoice = vi.fn(async () => undefined);
    ownership.register({
      label: 'Session',
      eligible: true,
      controller: { state: 'disabled', activateVoice, deactivateVoice: async () => undefined },
    });
    let release!: (value: VoiceOwnershipCommand) => void;
    const old = new Promise<VoiceOwnershipCommand>((resolve) => {
      release = resolve;
    });
    const syncOwnership = vi
      .fn<() => Promise<VoiceOwnershipCommand | undefined>>()
      .mockReturnValueOnce(old)
      .mockResolvedValue(undefined);
    const bridge = new SessionVoiceOwnershipBridge(ownership, { syncOwnership }, { setTimeout, clear: clearTimeout });
    try {
      bridge.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(syncOwnership).toHaveBeenCalledOnce();
      bridge.stop();
      bridge.start();
      await vi.advanceTimersByTimeAsync(0);
      release(command('expired', 'activate'));
      await vi.advanceTimersByTimeAsync(250);
      expect(syncOwnership).toHaveBeenCalledTimes(3);
      expect(activateVoice).not.toHaveBeenCalled();
      expect(ownership.snapshot().acknowledgement).toBeUndefined();
      bridge.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      bridge.stop();
      vi.useRealTimers();
    }
  });

  it('keeps the source selected until its response finishes speaking, then hands off', async () => {
    const source = new SessionVoiceOwnership();
    const target = new SessionVoiceOwnership();
    let sourceState: 'active' | 'disabled' = 'active';
    let targetState: 'active' | 'disabled' = 'disabled';
    let confirmRelease!: () => void;
    const releaseDevice = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          confirmRelease = resolve;
        }),
    );
    source.register({
      media: { releaseDevice },
      label: 'Source',
      eligible: true,
      controller: {
        get state() {
          return sourceState;
        },
        activateVoice: async () => {
          sourceState = 'active';
        },
        deactivateVoice: async () => {
          sourceState = 'disabled';
        },
      },
    });
    target.register({
      label: 'Target',
      eligible: true,
      controller: {
        get state() {
          return targetState;
        },
        activateVoice: async () => {
          targetState = 'active';
        },
        deactivateVoice: async () => {
          targetState = 'disabled';
        },
      },
    });
    const coordinator = new VoiceOwnershipCoordinator(
      { send: (sessionId, value) => (sessionId === 'source' ? source : target).command(value) },
      vi.fn(),
      { now: () => 0, createId: () => globalThis.crypto.randomUUID() },
    );
    coordinator.update('source', source.registration()!);
    coordinator.update('target', target.registration()!);
    await coordinator.publishCatalogs();
    expect(source.handoff(1, source.snapshot().catalogRevision)).toBeDefined();

    let speaking = true;
    const bridge = new SessionVoiceOwnershipBridge(
      source,
      {
        syncOwnership: async (snapshot) => {
          coordinator.update('source', snapshot.registration!);
          if (snapshot.handoff)
            await coordinator.handoff('source', snapshot.handoff.handle, snapshot.handoff.catalogRevision);
          return undefined;
        },
      },
      { setTimeout, clear: clearTimeout },
      250,
      () => undefined,
      () => speaking,
    );
    await bridge.synchronize();
    expect(sourceState).toBe('active');
    expect(targetState).toBe('disabled');
    expect(coordinator.payload().activeSessionId).toBe('source');

    speaking = false;
    const pending = bridge.synchronize();
    await vi.waitFor(() => expect(releaseDevice).toHaveBeenCalledOnce());
    expect(sourceState).toBe('disabled');
    expect(targetState).toBe('disabled');
    expect(coordinator.payload().handoff?.phase).toBe('preparing');
    confirmRelease();
    await pending;
    expect(sourceState).toBe('disabled');
    expect(targetState).toBe('active');
    expect(coordinator.payload().activeSessionId).toBe('target');
  });
});

describe('VoiceOwnershipCoordinator', () => {
  it('orders overlapping activations and releases the permit after a delivery fails', async () => {
    const calls: string[] = [];
    let reject!: (error: Error) => void;
    const stalled = new Promise<VoiceOwnershipAcknowledgement>((_, fail) => {
      reject = fail;
    });
    const coordinator = new VoiceOwnershipCoordinator(
      {
        send: async (id, request) => {
          calls.push(id);
          return id === 'first' ? stalled : acknowledgement(request, true);
        },
      },
      vi.fn(),
      { now: () => 0, createId: () => crypto.randomUUID() },
    );
    for (const id of ['first', 'second']) coordinator.update(id, registration(id, id, false));
    const first = coordinator.activate('first');
    const second = coordinator.activate('second');
    await vi.waitFor(() => expect(calls).toEqual(['first']));
    reject(new Error('Owner unavailable.'));
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(true);
    expect(calls).toEqual(['first', 'second']);
    expect(coordinator.activeSessionId()).toBe('second');
  });

  it('reuses a detached generation, then invalidates on ack, revision, eligibility and expiry', async () => {
    let now = 0;
    const owner = new VoiceOwnershipCoordinator({ send: async (_, cmd) => acknowledgement(cmd, true) }, vi.fn(), {
      now: () => now,
      createId: () => 'id',
      leaseMs: 10,
    });
    const target = registration('lease', 'A', false);
    owner.update('a', target);
    const revision = owner.catalogRevision();
    const first = owner.catalog('source');
    first[0]!.label = 'mutated';
    now = 1;
    owner.update('a', target);
    expect(owner.catalogRevision()).toBe(revision);
    expect(owner.catalog('source')[0]?.label).toBe('A');
    expect(owner.catalog('a')).toEqual([]);
    await owner.publishCatalogs();
    const active = owner.catalogRevision();
    expect(active).not.toBe(revision);
    expect(owner.catalog('source')).toEqual([]);
    owner.update('a', { ...target, active: true, revision: 2 });
    const revised = owner.catalogRevision();
    expect(revised).not.toBe(active);
    owner.update('a', { ...target, active: true, revision: 2, eligible: false });
    const ineligible = owner.catalogRevision();
    expect(ineligible).not.toBe(revised);
    now += 11;
    expect(owner.catalogRevision()).not.toBe(ineligible);
    expect(owner.registration('a')).toBeUndefined();
  });

  it.each([{ commandId: 'wrong' }, { action: 'activate' as const }, { ok: false }])(
    'rejects invalid catalog ack %o without updating the participant',
    async (patch) => {
      const owner = new VoiceOwnershipCoordinator(
        { send: async (_, cmd) => ({ ...acknowledgement(cmd, true), ...patch }) },
        vi.fn(),
        { now: () => 0, createId: () => 'id' },
      );
      owner.update('a', registration('lease', 'A', false));
      const revision = owner.catalogRevision();
      expect(await owner.publishCatalogs()).toMatchObject([{ sessionId: 'a', error: expect.any(Error) }]);
      expect(owner.registration('a')?.active).toBe(false);
      expect(owner.catalogRevision()).toBe(revision);
    },
  );

  it('does not mutate or renew a replacement lease when a catalog reply arrives late', async () => {
    let now = 0;
    let finish!: () => void;
    const owner = new VoiceOwnershipCoordinator(
      {
        send: (_, cmd) =>
          new Promise((resolve) => {
            finish = () => resolve(acknowledgement(cmd, true));
          }),
      },
      vi.fn(),
      { now: () => now, createId: () => 'id', leaseMs: 10 },
    );
    owner.update('a', registration('lease', 'A', false));
    const pending = owner.publishCatalogs();
    await vi.waitFor(() => expect(finish).toBeDefined());
    now = 2;
    owner.update('a', registration('new', 'A', false));
    now = 8;
    finish();
    await pending;
    expect(owner.registration('a')?.active).toBe(false);
    now = 13;
    expect(owner.registration('a')).toBeUndefined();
  });
  function harness(
    fail?: (sessionId: string, command: VoiceOwnershipCommand) => boolean,
    liveSessionId?: () => string | null,
    releaseBlocked?: (sessionId: string) => boolean,
  ) {
    const states = new Map<string, boolean>();
    const deliveries: string[] = [];
    const selections: Array<string | null> = [];
    const publications: Array<{ activeSessionId: string | null; handoff?: { phase: string } }> = [];
    let nextId = 0;
    const coordinator = new VoiceOwnershipCoordinator(
      {
        async send(sessionId, value) {
          deliveries.push(`${sessionId}:${value.action}`);
          if (value.action === 'catalog') return acknowledgement(value, states.get(sessionId) === true);
          const current = states.get(sessionId) === true;
          const nextActive =
            value.action === 'activate'
              ? true
              : value.action === 'deactivate' || value.action === 'fence'
                ? false
                : current;
          if (fail?.(sessionId, value)) return acknowledgement(value, current, false);
          states.set(sessionId, nextActive);
          return acknowledgement(value, nextActive);
        },
      },
      (payload) => {
        selections.push(payload.activeSessionId);
        publications.push(payload);
      },
      {
        now: () => 0,
        createId: () => `command-${++nextId}`,
        ...(liveSessionId ? { liveSessionId } : {}),
        ...(releaseBlocked ? { releaseBlocked } : {}),
      },
    );
    const update = (sessionId: string, leaseId: string, label: string, active: boolean) => {
      states.set(sessionId, active);
      coordinator.update(sessionId, registration(leaseId, label, active));
    };
    return { coordinator, deliveries, selections, publications, states, update };
  }

  it('refuses daily work in another session while Live is talking, and reports who holds daily work', async () => {
    let live: string | null = 'live-session';
    const h = harness(undefined, () => live);
    h.update('live-session', 'lease-live', 'Live Session', false);
    h.update('target', 'lease-target', 'Target', false);
    h.deliveries.length = 0;

    await expect(h.coordinator.activate('target')).resolves.toBe(false);
    expect(h.deliveries).toEqual([]);
    expect(h.coordinator.activeSession('live-session')).toBeUndefined();

    live = null;
    await expect(h.coordinator.activate('target')).resolves.toBe(true);
    expect(h.coordinator.activeSession('live-session')).toBe('Target');
    expect(h.coordinator.activeSession('target')).toBeUndefined();
  });
  it('deactivates every other active session sequentially before activation', async () => {
    const h = harness();
    h.update('source', 'lease-source', 'Source', true);
    h.update('other', 'lease-other', 'Other', true);
    h.update('target', 'lease-target', 'Target', false);
    h.deliveries.length = 0;
    h.selections.length = 0;

    await expect(h.coordinator.activate('target')).resolves.toBe(true);

    expect(h.deliveries).toEqual(['other:deactivate', 'source:deactivate', 'target:activate']);
    expect(h.selections).toEqual(['target']);
    expect(h.states).toEqual(
      new Map([
        ['source', false],
        ['other', false],
        ['target', true],
      ]),
    );
  });

  it('does not rebind after an inactive acknowledgement while host release remains blocked', async () => {
    const h = harness(undefined, undefined, (id) => id === 'source');
    h.update('source', 'source-lease', 'Source', true);
    h.update('target', 'target-lease', 'Target', false);
    await expect(h.coordinator.handoff('source', h.coordinator.catalog('source')[0]!.handle)).resolves.toBe(false);
    expect(h.publications.map((payload) => payload.handoff?.phase)).not.toContain('rebinding');
    expect(h.deliveries).not.toContain('target:activate');
  });

  it('hands off by turning off the source, selecting the target, then turning on the target', async () => {
    const h = harness();
    h.update('source-private-id', 'source-lease', 'Source', true);
    h.update('target-private-id', 'target-lease', 'Target', false);
    const catalog = h.coordinator.catalog('source-private-id');
    expect(catalog).toEqual([{ handle: 'target-lease:1', label: 'Target', order: 1 }]);
    expect(JSON.stringify(catalog)).not.toContain('target-private-id');
    h.deliveries.length = 0;
    h.selections.length = 0;
    h.publications.length = 0;

    await expect(h.coordinator.handoff('source-private-id', catalog[0]!.handle)).resolves.toBe(true);

    expect(h.deliveries).toEqual([
      'target-private-id:prepare',
      'source-private-id:deactivate',
      'target-private-id:activate',
      'target-private-id:readiness',
    ]);
    expect(h.selections).toEqual(['source-private-id', 'source-private-id', 'target-private-id', 'target-private-id']);
    expect(h.publications.map((payload) => payload.handoff?.phase)).toEqual([
      'preparing',
      'rebinding',
      'rebinding',
      undefined,
    ]);
    expect(h.states.get('source-private-id')).toBe(false);
    expect(h.states.get('target-private-id')).toBe(true);
  });

  it('fences a prepared target replaced during handoff without releasing the source', async () => {
    let resolvePrepare!: (value: VoiceOwnershipAcknowledgement) => void;
    let prepareCommand: VoiceOwnershipCommand | undefined;
    const deliveries: string[] = [];
    const coordinator = new VoiceOwnershipCoordinator(
      {
        async send(sessionId, value) {
          deliveries.push(`${sessionId}:${value.action}`);
          if (value.action === 'prepare') {
            prepareCommand = value;
            return new Promise<VoiceOwnershipAcknowledgement>((resolve) => {
              resolvePrepare = resolve;
            });
          }
          return acknowledgement(value, false);
        },
      },
      () => undefined,
      { now: () => 0, createId: () => globalThis.crypto.randomUUID() },
    );
    coordinator.update('source', registration('source-lease', 'Source', true));
    coordinator.update('target', registration('target-lease', 'Target', false));
    const handoff = coordinator.handoff('source', 'target-lease:1');
    await vi.waitFor(() => expect(prepareCommand).toBeDefined());
    coordinator.update('target', { ...registration('replacement-lease', 'Replacement', false), revision: 2 });
    resolvePrepare(acknowledgement(prepareCommand!, false));

    await expect(handoff).resolves.toBe(false);
    expect(deliveries).toEqual(['target:prepare', 'target:fence']);
    expect(coordinator.payload().activeSessionId).toBe('source');
  });

  function pendingActivation() {
    let now = 0;
    let resolveActivate!: (value: VoiceOwnershipAcknowledgement) => void;
    let activateCommand: VoiceOwnershipCommand | undefined;
    const selections: Array<string | null> = [];
    const coordinator = new VoiceOwnershipCoordinator(
      {
        async send(_sessionId, value) {
          if (value.action !== 'activate') return acknowledgement(value, false);
          activateCommand = value;
          return new Promise<VoiceOwnershipAcknowledgement>((resolve) => {
            resolveActivate = resolve;
          });
        },
      },
      (payload) => selections.push(payload.activeSessionId),
      { leaseMs: 100, now: () => now, createId: () => globalThis.crypto.randomUUID() },
    );
    coordinator.update('target', registration('target-lease', 'Target', false));
    coordinator.update('other', registration('other-lease', 'Other', false));
    const activation = coordinator.activate('target');
    return {
      coordinator,
      selections,
      activation,
      setNow: (value: number) => {
        now = value;
      },
      started: () => vi.waitFor(() => expect(activateCommand).toBeDefined()),
      settle: (active: boolean, ok = true) => resolveActivate(acknowledgement(activateCommand!, active, ok)),
    };
  }

  it('keeps a starting session selected and registered until its activation settles', async () => {
    const h = pendingActivation();
    await h.started();

    // The sync that fetched the activate command still reports the target inactive.
    h.coordinator.update('target', registration('target-lease', 'Target', false));
    // The target stops syncing while it starts; another session's update prunes stale leases.
    h.setNow(101);
    h.coordinator.update('other', registration('other-lease', 'Other', false));
    expect(h.selections).toEqual(['target']);
    expect(h.coordinator.registration('target')).toBeDefined();

    h.settle(true);
    await expect(h.activation).resolves.toBe(true);
    expect(h.coordinator.payload().activeSessionId).toBe('target');
  });

  it('drops a starting session that is stopped or replaced before its activation settles', async () => {
    const h = pendingActivation();
    await h.started();

    h.coordinator.update('target', { ...registration('target-lease', 'Target', false), revision: 2 });
    expect(h.selections).toEqual(['target', null]);

    h.settle(false, false);
    await expect(h.activation).resolves.toBe(false);
  });

  it('releases the reservation when activation is rejected', async () => {
    const h = pendingActivation();
    await h.started();
    h.settle(false, false);
    await expect(h.activation).resolves.toBe(false);
    expect(h.coordinator.payload().activeSessionId).toBeNull();

    h.setNow(101);
    h.coordinator.update('other', registration('other-lease', 'Other', false));
    expect(h.coordinator.registration('target')).toBeUndefined();
  });

  it('restores source ownership if target activation fails and reports staged failure', async () => {
    const h = harness((sessionId, value) => sessionId === 'target' && value.action === 'activate');
    h.update('source', 'source-lease', 'Source', true);
    h.update('target', 'target-lease', 'Target', false);
    h.selections.length = 0;

    await expect(h.coordinator.handoff('source', 'target-lease:1')).resolves.toBe(false);

    expect(h.deliveries.slice(-4)).toEqual(['target:fence', 'source:prepare', 'source:activate', 'source:readiness']);
    expect(h.states.get('source')).toBe(true);
    expect(h.states.get('target')).toBe(false);
    expect(h.selections.at(-1)).toBe('source');
    expect(h.publications.at(-1)?.handoff?.phase).toBe('failed');
  });

  it('never restarts the source if the exact target fence is unconfirmed', async () => {
    const h = harness((id, value) => id === 'target' && (value.action === 'readiness' || value.action === 'fence'));
    h.update('source', 'source-lease', 'Source', true);
    h.update('target', 'target-lease', 'Target', false);
    expect(await h.coordinator.handoff('source', 'target-lease:1')).toBe(false);
    expect(h.deliveries.at(-1)).toBe('target:fence');
    expect(h.states.get('source')).toBe(false);
  });

  it('checks a cold peer before release and only prepares the promoted lease after rebinding', async () => {
    const steps: string[] = [];
    const peer = 'peer/paired/target';
    let checked = false;
    let rebound = false;
    let mono = 0;
    const hub = new VoiceOwnershipCoordinator(
      {
        async send(id, cmd) {
          steps.push(cmd.action);
          if (id === 'source') {
            mono += 20_000;
            return acknowledgement(cmd, false);
          }
          expect(rebound).toBe(true);
          expect(cmd.leaseId).toBe('promoted');
          if (cmd.action === 'activate') expect(cmd.transactionDeadlineMono).toBe(30_000);
          return acknowledgement(cmd, cmd.action === 'commit-activation');
        },
      },
      (payload) => {
        if (payload.handoff?.phase === 'rebinding' && !rebound) {
          rebound = true;
          steps.push('rebind');
        }
      },
      {
        now: () => 100,
        monotonicNow: () => mono,
        createId: () => globalThis.crypto.randomUUID(),
        checkColdTarget: async (id) => {
          steps.push('check');
          return id === peer && checked;
        },
        warmTarget: (id) => (id === peer && rebound ? registration('promoted', 'Target', false) : undefined),
      },
    );
    hub.update('source', registration('source', 'Source', true));
    hub.updateColdTarget(peer);
    const revision = hub.catalogRevision();
    const handle = hub.catalog('source')[0]!.handle;
    expect(await hub.handoff('source', handle, revision, 'attempt1')).toBe(false);
    expect(steps).toEqual(['check']);
    checked = true;
    expect(await hub.handoff('source', handle, revision, 'attempt2')).toBe(true);
    expect(steps).toEqual([
      'check',
      'check',
      'deactivate',
      'rebind',
      'prepare',
      'activate',
      'readiness',
      'commit-activation',
    ]);
    expect(hub.catalogRevision()).not.toBe(revision);
  });

  it('expires inactive leases and publishes no selected browser session', () => {
    let now = 0;
    const selections: Array<string | null> = [];
    const coordinator = new VoiceOwnershipCoordinator(
      { send: async (_sessionId, value) => acknowledgement(value, false) },
      (payload) => selections.push(payload.activeSessionId),
      { now: () => now, createId: () => 'command', leaseMs: 100 },
    );
    coordinator.update('source', registration('source-lease', 'Source', true));
    expect(coordinator.payload().activeSessionId).toBe('source');
    now = 101;
    expect(coordinator.payload().activeSessionId).toBeNull();
    expect(selections).toEqual(['source', null]);
  });

  it('rejects missing, inactive, stale, and ineligible participants', async () => {
    const h = harness();
    h.update('source', 'source-lease', 'Same', false);
    h.update('target', 'target-lease', 'Same', false);
    h.update('another', 'another-lease', 'Same', false);
    expect(h.coordinator.catalog('source').map((target) => target.handle)).toEqual([
      'another-lease:1',
      'target-lease:1',
    ]);
    expect(await h.coordinator.handoff('missing', 'target-lease')).toBe(false);
    expect(await h.coordinator.handoff('source', 'target-lease:1')).toBe(false);
    expect(await h.coordinator.activate('missing')).toBe(false);
    h.coordinator.update('target', {
      ...registration('target-lease', 'Updated', false),
      revision: 2,
      eligible: false,
    });
    h.coordinator.update('target', registration('target-lease', 'Stale', false));
    expect(h.coordinator.catalog('source').map((target) => target.handle)).toEqual(['another-lease:1']);
    expect(await h.coordinator.activate('target')).toBe(false);

    h.update('source', 'source-lease', 'Source', true);
    expect(await h.coordinator.handoff('source', 'missing-handle')).toBe(false);
    h.update('another', 'another-lease', 'Same', true);
    expect(await h.coordinator.activate('another')).toBe(true);
  });

  it.each(['another session changes', 'the target changes', 'the list was already old'] as const)(
    'checks a held move against its own target while the source finishes speaking: %s',
    async (scenario) => {
      const h = harness();
      h.update('source', 'source-lease', 'Source', true);
      h.update('target', 'target-lease', 'Target', false);
      h.update('other', 'other-lease', 'Other', false);
      const request = {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        requestId: 'move',
        deadlineMs: 60_000,
        handle: 'target-lease:1',
        catalogRevision: h.coordinator.catalogRevision(),
      } as const;
      const sync = () => h.coordinator.pendingTransfer('source', { request, phase: 'waiting', heldCount: 1 });
      if (scenario !== 'the list was already old') {
        sync();
        expect(h.coordinator.payload().transfer).toMatchObject({ phase: 'waiting', targetSessionId: 'target' });
      }
      const id = scenario === 'the target changes' ? 'target' : 'other';
      // The new name also moves the target to another number in the list.
      h.coordinator.update(id, { ...registration(`${id}-lease`, 'Zed', false), revision: 2 });
      expect(h.coordinator.catalogRevision()).not.toBe(request.catalogRevision);
      sync();
      const moves = scenario === 'another session changes';
      expect(h.coordinator.payload().transfer?.phase).toBe(moves ? 'waiting' : undefined);

      const { handle, catalogRevision, requestId } = request;
      await expect(h.coordinator.handoff('source', handle, catalogRevision, requestId, request)).resolves.toBe(moves);
      expect(Object.fromEntries(h.states)).toEqual({ source: !moves, target: moves, other: false });
    },
  );
  it('cancels target activation when another active session cannot deactivate', async () => {
    const h = harness((sessionId, value) => sessionId === 'source' && value.action === 'deactivate');
    h.update('source', 'source-lease', 'Source', true);
    h.update('target', 'target-lease', 'Target', false);
    h.deliveries.length = 0;

    await expect(h.coordinator.activate('target')).resolves.toBe(false);

    expect(h.deliveries).toEqual(['source:deactivate', 'target:deactivate']);
    expect(h.states.get('source')).toBe(true);

    const handoff = harness((sessionId, value) => sessionId === 'source' && value.action === 'deactivate');
    handoff.update('source', 'source-lease', 'Source', true);
    handoff.update('target', 'target-lease', 'Target', false);
    handoff.deliveries.length = 0;
    await expect(handoff.coordinator.handoff('source', 'target-lease:1')).resolves.toBe(false);
    expect(handoff.deliveries).toEqual(['target:prepare', 'source:deactivate', 'target:fence']);
  });

  it('rejects malformed or failed deliveries and tolerates participant removal during a catalog', async () => {
    const malformed = new VoiceOwnershipCoordinator(
      {
        send: async (_sessionId, value) => ({
          ...acknowledgement(value, false),
          commandId: 'different-command',
        }),
      },
      () => undefined,
      { now: () => 0, createId: () => 'malformed-command' },
    );
    malformed.update('target', registration('target-lease', 'Target', false));
    expect(await malformed.activate('target')).toBe(false);

    const throwing = new VoiceOwnershipCoordinator(
      { send: async () => Promise.reject(new Error('unreachable')) },
      () => undefined,
      { now: () => 0, createId: () => 'throwing-command' },
    );
    throwing.update('target', registration('target-lease', 'Target', false));
    expect(await throwing.activate('target')).toBe(false);

    let resolve!: (ack: VoiceOwnershipAcknowledgement) => void;
    let delivered: VoiceOwnershipCommand | undefined;
    const pending = new Promise<VoiceOwnershipAcknowledgement>((accept) => {
      resolve = accept;
    });
    const removed = new VoiceOwnershipCoordinator(
      {
        send: async (_sessionId, value) => {
          delivered = value;
          return pending;
        },
      },
      () => undefined,
      { now: () => 0, createId: () => 'catalog-command' },
    );
    removed.update('target', registration('target-lease', 'Target', true));
    const publishing = removed.publishCatalogs();
    await vi.waitFor(() => expect(delivered).toBeDefined());
    removed.remove('target');
    resolve(acknowledgement(delivered!, true));
    await expect(publishing).resolves.toEqual([]);
  });

  it('delivers catalogs to healthy participants after an unavailable one fails', async () => {
    const delivered: string[] = [];
    const coordinator = new VoiceOwnershipCoordinator(
      {
        async send(sessionId, value) {
          if (sessionId === 'expired') throw new Error('Voice ownership command failed with HTTP 503.');
          delivered.push(sessionId);
          return acknowledgement(value, false);
        },
      },
      () => undefined,
      { now: () => 0, createId: () => 'catalog-command' },
    );
    coordinator.update('expired', registration('expired-lease', 'Expired', false));
    coordinator.update('healthy', registration('healthy-lease', 'Healthy', false));

    const failures = await coordinator.publishCatalogs(['expired', 'healthy']);

    expect(failures.map((failure) => failure.sessionId)).toEqual(['expired']);
    expect(delivered).toEqual(['healthy']);
  });
});

describe('voice ownership package API bridge', () => {
  it('holds a hub command until the owning session acknowledges it', async () => {
    let state: 'disabled' | 'active' = 'disabled';
    const ownership = new SessionVoiceOwnership();
    ownership.register({
      label: 'Session',
      eligible: true,
      controller: {
        get state() {
          return state;
        },
        activateVoice: async () => {
          state = 'active';
        },
        deactivateVoice: async () => {
          state = 'disabled';
        },
      },
    });
    const api = createVoiceMediaApi({ internalToken: 'internal', hubToken: 'hub', ownershipCommandTimeoutMs: 1_000 });
    const fetch = (request: Request) => Promise.resolve(api.fetch(request));
    const connected = await fetch(
      new Request(`http://voice.test${VOICE_MEDIA_ROUTES.clientConnect}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
            version: 1,
            deviceId: 'device-a',
            instanceId: 'tab-a',
            clientKind: 'web',
            deviceName: 'A',
            nameUpdatedAt: 0,
          }),
        },
        body: JSON.stringify({
          version: VOICE_MEDIA_PROTOCOL_VERSION,
          clientId: 'tab-a',
          connectionId: 'connection-a',
          clientKind: 'browser',
          controlLocation: 'local',
          capabilities: {
            capture: true,
            playback: true,
            captureActivity: true,
            autonomousOrchestration: true,
            playbackDucking: true,
          },
        }),
      }),
    );
    expect(connected.status).toBe(200);

    const sync = (snapshot: VoiceOwnershipSessionSnapshot) =>
      fetch(
        new Request(`http://voice.test${VOICE_OWNERSHIP_ROUTES.sync}`, {
          method: 'POST',
          headers: { authorization: 'Bearer internal', 'content-type': 'application/json' },
          body: JSON.stringify(snapshot),
        }),
      );

    expect((await sync(ownership.snapshot())).status).toBe(200);
    const catalog = { ...command('refresh', 'catalog'), targets: [], catalogRevision: 'v1' };
    const refresh = fetch(
      new Request(`http://voice.test${VOICE_OWNERSHIP_ROUTES.command}`, {
        method: 'POST',
        headers: { authorization: 'Bearer hub', 'content-type': 'application/json' },
        body: JSON.stringify(catalog),
      }),
    );
    await vi.waitFor(async () =>
      expect(await (await sync(ownership.snapshot())).json()).toMatchObject({ command: catalog }),
    );
    const activate = command('api-activate', 'activate');
    const pending = fetch(
      new Request(`http://voice.test${VOICE_OWNERSHIP_ROUTES.command}`, {
        method: 'POST',
        headers: { authorization: 'Bearer hub', 'content-type': 'application/json' },
        body: JSON.stringify(activate),
      }),
    );

    let delivered: VoiceOwnershipCommand | undefined;
    await vi.waitFor(async () => {
      const response = await sync(ownership.snapshot());
      const body = (await response.json()) as { command?: unknown };
      delivered = parseVoiceOwnershipCommand(body.command);
      if (delivered?.commandId === 'refresh') await ownership.command(delivered);
      expect(delivered).toEqual(activate);
    });
    expect((await refresh).status).toBe(200);
    await ownership.command(delivered!);
    expect((await sync(ownership.snapshot())).status).toBe(200);

    const response = await pending;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ commandId: 'api-activate', ok: true, active: true });

    const stateResponse = await fetch(
      new Request(`http://voice.test${VOICE_OWNERSHIP_ROUTES.state}`, {
        headers: { authorization: 'Bearer hub' },
      }),
    );
    await expect(stateResponse.json()).resolves.toMatchObject({ registration: { active: true }, targets: [] });
  });
});

describe('Daily Work endpoint leases', () => {
  const endpoint = {
    logicalDeviceId: 'phone',
    registrationId: 'phone-tab',
    registrationGeneration: 2,
    deviceCatalogRevision: 'devices-2',
    label: 'Phone',
  };

  it('transfers only to the explicit current registration after strict catalog validation', async () => {
    const runtime = (label: string, initial: 'active' | 'disabled') => {
      const ownership = new SessionVoiceOwnership();
      let state = initial;
      ownership.register({
        media: { releaseDevice: async () => undefined },
        label,
        eligible: true,
        controller: {
          get state() {
            return state;
          },
          async activateVoice() {
            state = 'active';
          },
          async deactivateVoice() {
            state = 'disabled';
          },
        },
      });
      return ownership;
    };
    const ownership = runtime('Source', 'active');
    const target = runtime('Target', 'disabled');
    const calls: string[] = [];
    const options = { now: () => 1, createId: () => globalThis.crypto.randomUUID() };
    const phone = new VoiceOwnershipCoordinator(
      {
        async send(id, value) {
          calls.push('phone:' + id + ':' + value.action);
          const ack = await target.command(value);
          phone.update(id, { ...target.snapshot().registration!, deviceId: 'phone' });
          return ack;
        },
      },
      vi.fn(),
      { ...options, deviceId: 'phone' },
    );
    const desktop = new VoiceOwnershipCoordinator(
      {
        async send(id, value) {
          if (value.action === 'catalog') return ownership.command(parseVoiceOwnershipCommand(value)!);
          calls.push('desktop:' + id + ':' + value.action);
          const ack = await ownership.command(value);
          desktop.update(id, { ...ownership.snapshot().registration!, deviceId: 'desktop' });
          return ack;
        },
      },
      vi.fn(),
      {
        ...options,
        deviceId: 'desktop',
        devices: () => [endpoint, { ...endpoint, registrationId: 'other-tab' }],
        coordinatorForDevice: (device) => (device.registrationId === endpoint.registrationId ? phone : undefined),
      },
    );
    desktop.update('source', { ...ownership.registration()!, deviceId: 'desktop' });
    desktop.update('target', target.registration()!);
    phone.update('target', { ...target.registration()!, deviceId: 'phone' });
    expect(await desktop.publishCatalogs(['source'])).toEqual([]);
    const snapshot = ownership.snapshot();
    expect(snapshot.devices?.[0]).toEqual(endpoint);
    const selection = { targetDeviceId: 'phone', deviceCatalogRevision: 'devices-2' };
    expect(() => ownership.handoff(1, snapshot.catalogRevision, selection)).toThrow('ambiguousDevice');
    expect(() =>
      ownership.handoff(1, snapshot.catalogRevision, { ...selection, deviceCatalogRevision: 'old' }),
    ).toThrow('staleCatalog');
    expect(() =>
      ownership.handoff(1, snapshot.catalogRevision, { ...selection, registrationId: 'unauthorized' }),
    ).toThrow('deviceUnavailable');
    const handoff = parseVoiceOwnershipHandoffRequest(
      ownership.handoff(1, snapshot.catalogRevision, { ...selection, registrationId: 'phone-tab' }),
    )!;
    expect(await desktop.handoff('source', handoff.handle, handoff.catalogRevision)).toBe(false);
    expect(await desktop.handoff('source', handoff.handle, handoff.catalogRevision, handoff.requestId, handoff)).toBe(
      true,
    );
    expect(calls).toEqual([
      'phone:target:prepare',
      'desktop:source:deactivate',
      'phone:target:activate',
      'phone:target:readiness',
    ]);
    expect(phone.payload().activeSessionId).toBe('target');
    expect(desktop.payload().activeSessionId).toBeNull();
  });

  it('refuses to publish or renew a registration revoked while activation is pending', async () => {
    let current = true;
    const publish = vi.fn();
    const coordinator = new VoiceOwnershipCoordinator(
      {
        async send(_id, value) {
          current = false;
          return acknowledgement(value, true);
        },
      },
      publish,
      { now: () => 1, createId: () => 'id', current: () => current, devices: () => [endpoint] },
    );
    coordinator.update('target', registration('lease', 'Target', false));
    expect(await coordinator.activate('target')).toBe(false);
    expect(coordinator.registration('target')).toBeUndefined();
    expect(coordinator.liveCatalog('source')).toMatchObject({ devices: [], targets: [] });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('does not apply an old heartbeat catalog to a replacement runtime', async () => {
    const ownership = new SessionVoiceOwnership();
    const input = {
      label: 'Session',
      eligible: true,
      controller: { state: 'active' as const, activateVoice: vi.fn(), deactivateVoice: vi.fn() },
    };
    ownership.register(input);
    const bridge = new SessionVoiceOwnershipBridge(
      ownership,
      {
        async syncOwnership() {
          ownership.register(input);
          return { ...command('old', 'catalog'), targets: [], devices: [endpoint], catalogRevision: 'old' };
        },
      },
      { setTimeout: vi.fn(), clear: vi.fn() },
    );
    await bridge.synchronize();
    expect(ownership.snapshot().devices).toBeUndefined();
  });
});
