import {
  IntelligenceDeltaBatchSchema,
  type IntelligenceSignal,
  type IntelligenceSuppression,
} from '@agimon-ai/po-core/intelligence';
import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { createWakeRecordAdapter } from '../../../src/services/recordAdapter';

const NOW_MS = Date.parse('2026-12-21T01:00:00.000Z');
const WIN_START = Date.parse('2026-12-21T00:00:00.000Z');
const WIN_END = Date.parse('2026-12-21T06:00:00.000Z');

function getRecordRef(signal: IntelligenceSignal): string {
  const ref = signal.references.find((r) => r.namespace === 'wake-record' && r.resourceType === 'record');
  if (!ref) throw new Error('Expected wake-record reference on signal');
  return ref.resourceId;
}

describe('createWakeRecordAdapter', () => {
  it('emits detached, deeply frozen, schema-valid intelligence batches', () => {
    const adapter = createWakeRecordAdapter({ now: () => NOW_MS });
    const windowObj = { id: 'obj-1', start: WIN_START, end: WIN_END };
    const record = {
      source: '@agimon-ai/po-routine',
      title: 'Daily standup summary',
      line: 'Prepare daily standup summary for team.',
      covers: false,
      due: true,
      progress: '1/2',
      deliveryKey: 'secret-delivery-key-xyz',
      objectiveWindow: windowObj,
    };

    const batch = adapter.adapt({
      source: '@agimon-ai/po-routine',
      records: [record],
      audience: { scope: 'personal', partitionKey: 'part-1' },
      lane: 'private',
    });

    expect(Value.Check(IntelligenceDeltaBatchSchema, batch)).toBe(true);
    expect(batch.items).toHaveLength(1);
    const signal = batch.items[0] as IntelligenceSignal;
    expect(signal.kind).toBe('signal');
    expect(signal.state).toBe('due');
    expect(signal.summary).toBe('Prepare daily standup summary for team.');

    // Mutating caller input does not mutate emitted evidence.
    record.title = 'MUTATED';
    record.line = 'MUTATED LINE';
    windowObj.id = 'MUTATED-ID';
    expect(signal.summary).toBe('Prepare daily standup summary for team.');
    expect(signal.references.some((r) => r.resourceId === 'obj-1')).toBe(true);

    // Output is deeply frozen.
    expect(Object.isFrozen(batch)).toBe(true);
    expect(Object.isFrozen(batch.items)).toBe(true);
    expect(Object.isFrozen(signal)).toBe(true);
    expect(Object.isFrozen(signal.references)).toBe(true);
    expect(Object.isFrozen(signal.references[0])).toBe(true);
    expect(Object.isFrozen(signal.audience)).toBe(true);

    // Opaque ref never embeds raw deliveryKey or private text.
    const serialized = JSON.stringify(batch);
    expect(serialized).not.toContain('secret-delivery-key-xyz');
  });

  it('keeps isCurrent() and delivered() callbacks strictly host-private', async () => {
    const isCurrent = vi.fn(async () => true);
    const delivered = vi.fn(async () => undefined);
    const adapter = createWakeRecordAdapter({ now: () => NOW_MS });

    const batch = adapter.adapt({
      source: '@agimon-ai/po-task',
      records: [
        {
          source: '@agimon-ai/po-task',
          title: 'Follow up on invoice',
          covers: false,
          due: true,
          deliveryKey: 'task:invoice:1',
          prompt: 'PRIVATE PROMPT INSTRUCTIONS SHOULD NEVER LEAK',
          isCurrent,
          delivered,
        },
        {
          source: '@agimon-ai/po-task',
          title: 'Record without callbacks',
          covers: false,
          deliveryKey: 'task:no-cb:2',
        },
      ],
    });

    expect(Value.Check(IntelligenceDeltaBatchSchema, batch)).toBe(true);
    const serialized = JSON.stringify(batch);
    expect(serialized).not.toContain('isCurrent');
    expect(serialized).not.toContain('delivered');
    expect(serialized).not.toContain('PRIVATE PROMPT INSTRUCTIONS SHOULD NEVER LEAK');

    const signalWithCb = batch.items[0] as IntelligenceSignal;
    const signalWithoutCb = batch.items[1] as IntelligenceSignal;
    expect('isCurrent' in signalWithCb).toBe(false);
    expect('delivered' in signalWithCb).toBe(false);

    const refWithCb = getRecordRef(signalWithCb);
    const refWithoutCb = getRecordRef(signalWithoutCb);

    expect(adapter.privateRefCount).toBe(2);
    expect(adapter.hasPrivateCallbacks(refWithCb)).toBe(true);
    expect(adapter.hasPrivateCallbacks(refWithoutCb)).toBe(false);

    await expect(adapter.isCurrent(refWithCb)).resolves.toBe(true);
    expect(isCurrent).toHaveBeenCalledTimes(1);

    // Known record without isCurrent callback remains valid; unknown ref fails closed.
    await expect(adapter.isCurrent(refWithoutCb)).resolves.toBe(true);
    await expect(adapter.isCurrent('wake-rec:unknown')).resolves.toBe(false);

    await expect(adapter.markDelivered(refWithCb)).resolves.toBe(true);
    expect(delivered).toHaveBeenCalledTimes(1);
    await expect(adapter.markDelivered(refWithoutCb)).resolves.toBe(false);
    await expect(adapter.markDelivered('wake-rec:unknown')).resolves.toBe(false);

    adapter.release(refWithCb);
    expect(adapter.privateRefCount).toBe(1);
    await expect(adapter.isCurrent(refWithCb)).resolves.toBe(false);

    adapter.clear();
    expect(adapter.privateRefCount).toBe(0);
  });

  it('preserves typed objectiveWindow, linkedObjectiveWindow, and waitingObjectiveWindow', () => {
    const adapter = createWakeRecordAdapter({ now: () => NOW_MS });

    const batch = adapter.adapt({
      source: '@agimon-ai/po-network',
      records: [
        {
          source: '@agimon-ai/po-network',
          title: 'Q4 revenue report',
          covers: false,
          due: true,
          deliveryKey: 'net:q4-rev',
          objectiveWindow: { id: 'obj-q4', start: WIN_START, end: WIN_END },
          linkedObjectiveWindow: { id: 'link-q4', start: WIN_START, end: WIN_END },
          waitingObjectiveWindow: { id: 'wait-q4', start: WIN_START, end: WIN_END },
        },
      ],
    });

    expect(Value.Check(IntelligenceDeltaBatchSchema, batch)).toBe(true);
    expect(batch.items).toHaveLength(2);

    const signal = batch.items[0] as IntelligenceSignal;
    const suppression = batch.items[1] as IntelligenceSuppression;

    expect(signal.kind).toBe('signal');
    expect(signal.state).toBe('waiting');
    expect(signal.references.map((r) => r.resourceType)).toEqual([
      'record',
      'objective-window',
      'linked-objective-window',
      'waiting-objective-window',
    ]);
    expect(signal.correlationKeys?.map((k) => k.kind)).toEqual([
      'objective-window',
      'linked-objective-window',
      'waiting-objective-window',
    ]);

    expect(suppression.kind).toBe('suppression');
    expect(suppression.reason).toBe('waiting-on-dependency');
    expect(suppression.until).toBe(new Date(WIN_END).toISOString());
    expect(suppression.targetRefs.map((r) => r.resourceType)).toEqual([
      'waiting-objective-window',
      'objective-window',
      'linked-objective-window',
    ]);
  });

  it('emits already-in-progress suppression when covers is true', () => {
    const adapter = createWakeRecordAdapter({ now: () => NOW_MS });

    const batch = adapter.adapt({
      source: '@agimon-ai/po-calendar',
      records: [
        {
          source: '@agimon-ai/po-calendar',
          title: 'Upcoming design review',
          covers: true,
          dueAt: NOW_MS + 30 * 60 * 1000,
          deliveryKey: 'cal:design-review',
        },
      ],
    });

    expect(Value.Check(IntelligenceDeltaBatchSchema, batch)).toBe(true);
    expect(batch.items).toHaveLength(2);

    const signal = batch.items[0] as IntelligenceSignal;
    const suppression = batch.items[1] as IntelligenceSuppression;
    expect(signal.state).toBe('covering');
    expect(suppression.kind).toBe('suppression');
    expect(suppression.reason).toBe('already-in-progress');
    expect(suppression.until).toBe(new Date(NOW_MS + 30 * 60 * 1000).toISOString());
  });

  it('strips all raw private text in organizational lanes and audiences', () => {
    const adapter = createWakeRecordAdapter({ now: () => NOW_MS });
    const secretTitle = 'Medical appointment with Dr. Smith';
    const secretLine = 'Leave at 2pm for private appointment';
    const secretPrompt = 'Do not share medical context with team';
    const secretProgress = 'confirmed-private-slot';
    const secretKey = 'private-cal-secret-key-999';

    for (const ctx of [
      { lane: 'organizational' as const, audience: { scope: 'org-seat' as const, seatId: 'seat-1' } },
      { audience: { scope: 'workspace' as const, workspaceId: 'ws-1' } },
      { audience: { scope: 'org-seat' as const, seatId: 'seat-1' } },
    ]) {
      const batch = adapter.adapt({
        source: '@agimon-ai/po-calendar',
        ...ctx,
        records: [
          {
            source: '@agimon-ai/po-calendar',
            title: secretTitle,
            line: secretLine,
            prompt: secretPrompt,
            progress: secretProgress,
            deliveryKey: secretKey,
            covers: true,
          },
        ],
      });

      expect(Value.Check(IntelligenceDeltaBatchSchema, batch)).toBe(true);
      const serialized = JSON.stringify(batch);
      expect(serialized).not.toContain(secretTitle);
      expect(serialized).not.toContain(secretLine);
      expect(serialized).not.toContain(secretPrompt);
      expect(serialized).not.toContain(secretProgress);
      expect(serialized).not.toContain(secretKey);

      const signal = batch.items[0] as IntelligenceSignal;
      expect(signal.summary).toBe('Standing wake record (covering) from @agimon-ai/po-calendar');
    }
  });

  it('skips malformed records and invalid windows without throwing or storing callbacks', () => {
    const badCb = vi.fn(async () => true);
    const adapter = createWakeRecordAdapter({ now: () => NOW_MS });

    const batch = adapter.adapt({
      source: '@agimon-ai/po-routine',
      records: [
        null,
        'not-an-object',
        { title: 'missing covers', isCurrent: badCb },
        { covers: true, title: '' },
        {
          source: '@agimon-ai/po-routine',
          title: 'Valid record with bad window',
          covers: false,
          objectiveWindow: { id: 'bad', start: WIN_END, end: WIN_START },
          waitingObjectiveWindow: { id: '', start: WIN_START, end: WIN_END },
        },
      ],
    });

    expect(Value.Check(IntelligenceDeltaBatchSchema, batch)).toBe(true);
    expect(batch.items).toHaveLength(1);
    expect(adapter.privateRefCount).toBe(1);
    const signal = batch.items[0] as IntelligenceSignal;
    expect(signal.state).toBe('standing');
    expect(signal.references).toHaveLength(1);
    expect(signal.correlationKeys).toBeUndefined();
  });

  it('exposes no scheduling API and produces deterministic opaque refs', () => {
    const adapter = createWakeRecordAdapter({ now: () => NOW_MS });
    expect('schedule' in adapter).toBe(false);
    expect('cancel' in adapter).toBe(false);

    const input = {
      source: '@agimon-ai/po-routine',
      records: [{ source: '@agimon-ai/po-routine', title: 'Check metrics', covers: false, deliveryKey: 'k-1' }],
    };
    const first = adapter.adapt(input);
    const second = adapter.adapt(input);
    expect(first.items[0]?.id).toBe(second.items[0]?.id);
    expect(first.items[0]?.revision).toBe(second.items[0]?.revision);
  });
});
