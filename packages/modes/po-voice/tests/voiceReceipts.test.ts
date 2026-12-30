import { PO_APPROVAL_VOICE_EVENT } from '@agimon-ai/po-core/approval';
import type { PoVoiceAdmissionReceipt, PoVoicePromptRequest } from '@agimon-ai/po-core/headless';
import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { LIVE_TRANSFER_EVENT } from '../src/services/globalLiveCompanion/type';
import { VoiceReceipts } from '../src/services/voiceServer/receipts';
import { VOICE_RECEIPT_TYPE } from '../src/types/voiceReceipt';
import { testMediaRegistration } from './support';

function setup() {
  const listeners = new Map<string, (value: unknown) => void>();
  const events: unknown[] = [];
  const bus: PoDirectEventBus = {
    publish(type, session, value) {
      if (session !== 'session') return;
      if (type === VOICE_RECEIPT_TYPE) events.push(value);
      listeners.get(type)?.(value);
    },
    subscribe(type, session, listener) {
      if (session === 'session') listeners.set(type, listener);
      return () => listeners.delete(type);
    },
    close() {},
  };
  const service = new VoiceReceipts('session', bus);
  const lease = new AbortController();
  const registration = testMediaRegistration('alice');
  const owner = {
    mediaRegistration: registration,
    sourceRegistration: registration,
    activation: 1,
    lease: lease.signal,
  };
  service.select(owner);
  const request: PoVoicePromptRequest = {
    registration,
    text: 'private speech',
    requestId: 'request',
    requestedDelivery: 'steer',
  };
  const waiting: PoVoiceAdmissionReceipt = {
    requestId: 'request',
    requestedDelivery: 'steer',
    reason: 'waiting_for_tool',
    admissionKind: 'harness_submission',
    submissionId: 'submission',
  };
  const kinds = () => events.map((event) => (event as { kind: unknown }).kind);
  return { service, lease, owner, request, waiting, events, bus, kinds };
}

describe('Voice receipt emission', () => {
  it('matches placement to the admitted handle, preserving synchronous callbacks without resurrecting on return', async () => {
    const { service, request, waiting, owner, events, kinds } = setup();
    const onPlacement = vi.fn();
    await service.observe({ ...request, onPlacement }, async (callbacks) => {
      callbacks.onAdmission?.({ ...waiting, requestId: 'wrong' });
      expect(events).toEqual([]);
      callbacks.onAdmission?.(waiting);
      callbacks.onSettlement?.({ ...waiting, submissionId: 'stale', status: 'removed' });
      expect(events).toEqual([
        {
          mediaRegistration: owner.mediaRegistration,
          sourceRegistration: owner.sourceRegistration,
          revision: 1,
          kind: 'waiting_for_tool',
        },
      ]);
      callbacks.onPlacement?.({ ...waiting, consumingRunId: 'run', entryId: 'entry', effectivePlacement: 'steer' });
      return waiting;
    });
    expect(onPlacement).toHaveBeenCalledOnce();
    expect(kinds()).toEqual(['waiting_for_tool', null]);
  });

  it('does not infer waiting from pending admission and ignores stale activation and request callbacks', async () => {
    const { service, owner, request, waiting, kinds, lease } = setup();
    let old: PoVoicePromptRequest | undefined;
    await service.observe(request, async (callbacks) => {
      old = callbacks;
      return { ...waiting, reason: 'pending' };
    });
    expect(kinds()).toEqual([]);
    await service.observe({ ...request, requestId: 'next' }, async () => ({ ...waiting, requestId: 'next' }));
    old?.onSettlement?.({ ...waiting, status: 'expired' });
    expect(kinds()).toEqual(['waiting_for_tool']);
    service.select({ ...owner, activation: 2 });
    old?.onAdmission?.(waiting);
    await service.observe(request, async () => ({
      requestId: 'request',
      requestedDelivery: 'steer',
      admissionKind: 'held_queue',
      heldEntryId: 'held',
      reason: 'explicit_queue',
    }));
    lease.abort();
    expect(kinds()).toEqual(['waiting_for_tool', null, 'queued', null]);
  });

  it('clears matching settlements and failures, and requires exact registrations', async () => {
    const { service, owner, request, waiting, kinds, bus } = setup();
    await service.observe({ ...request, registration: { ...request.registration } }, async () => waiting);
    expect(kinds()).toEqual([]);
    await service.observe(request, async (callbacks) => {
      callbacks.onAdmission?.(waiting);
      callbacks.onSettlement?.({ ...waiting, status: 'removed' });
      return waiting;
    });
    await expect(
      service.observe(request, async (callbacks) => {
        callbacks.onAdmission?.(waiting);
        throw new Error('uncertain');
      }),
    ).rejects.toThrow('uncertain');
    service.select({ ...owner, sourceRegistration: testMediaRegistration('other') });
    bus.publish(LIVE_TRANSFER_EVENT, 'session', { transactionId: 1, active: true });
    expect(kinds()).toEqual(['waiting_for_tool', null, 'waiting_for_tool', null]);
  });

  it.each([
    ['explicit_queue', 'queued'],
    ['approval_blocked', 'approval'],
    ['transfer_held', 'transfer'],
  ])('maps verified %s and ignores early settlement', async (reason, kind) => {
    const { service, request, kinds } = setup();
    const held = {
      requestId: request.requestId,
      requestedDelivery: request.requestedDelivery,
      admissionKind: 'held_queue',
      heldEntryId: 'held',
      reason,
    } as const;
    await service.observe(request, async (callbacks) => {
      callbacks.onSettlement?.({ ...held, status: 'disposed' });
      return held;
    });
    expect(kinds()).toEqual([]);
    await service.observe(request, async () => held);
    expect(kinds()).toEqual([kind]);
  });

  it('projects only matching transfers and verified approvals without exposing approval data', () => {
    const { service, owner, events, kinds, bus } = setup();
    service.select({
      ...owner,
      activation: 'route',
      sourceRegistration: testMediaRegistration('alice', { registrationId: 'global' }),
    });
    bus.publish(LIVE_TRANSFER_EVENT, 'session', { transactionId: 'stale', active: true });
    bus.publish(PO_APPROVAL_VOICE_EVENT, 'session', { id: 'invalid' });
    expect(kinds()).toEqual([]);
    bus.publish(LIVE_TRANSFER_EVENT, 'session', { transactionId: 'route', active: true });
    bus.publish(PO_APPROVAL_VOICE_EVENT, 'session', {
      id: 'private',
      toolCallId: 'private',
      operation: { kind: 'tool', name: 'shell' },
      requirement: 'ask',
      title: 'private',
      summary: 'private',
    });
    bus.publish(LIVE_TRANSFER_EVENT, 'session', { transactionId: 'route', active: false });
    bus.publish(PO_APPROVAL_VOICE_EVENT, 'session', undefined);
    expect(kinds()).toEqual(['transfer', 'approval', null]);
    expect(JSON.stringify(events)).not.toContain('private');
    expect(events.at(-1)).toMatchObject({ revision: 3 });
    service.close();
  });
});
