import type { SessionSwitchStatus } from '@agimon-ai/po-core/headless';
import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import { voiceControlCapabilities, voiceControlMethod, voiceControlV2Method } from '../src/schemas/voiceControl';
import { createVoiceSwitchOutcomes } from '../src/services/voiceServer/switchOutcomes';
import { testMediaRegistration } from './support';

const caller = testMediaRegistration('alice');
const complete: SessionSwitchStatus = { id: 'batch', from: {}, to: {}, phase: 'complete', retryable: false };

describe('Voice switch correlation', () => {
  it('retains detached results across reconnects only for the authenticated caller', () => {
    const journal = createVoiceSwitchOutcomes();
    const ticket = journal.begin(caller, 'one');
    ticket.complete();
    ticket.snapshot().switchOutcome.failedAxes.push('model');
    const rebound = testMediaRegistration('alice', {
      registrationId: 'new',
      hubConnectionId: 'new',
      registrationGeneration: 2,
    });
    expect(journal.lookup(rebound, 'one').switchOutcome).toMatchObject({ terminalPhase: 'complete', failedAxes: [] });
    for (const change of [
      { verifiedPrincipal: 'bob' },
      { originHostId: 'b' },
      { logicalDeviceId: 'other' },
      { instanceId: 'other' },
    ]) {
      expect(() => journal.lookup({ ...caller, ...change }, 'one')).toThrow('Unknown');
    }
    expect(() => journal.begin(caller, 'one')).toThrow('Duplicate');
    expect(() => journal.begin({ ...caller, verifiedPrincipal: '' }, 'two')).toThrow();
  });

  it.each(['started', 'joined', 'queued'] as const)(
    'observes %s until correlated settlement without leaking runtime keys',
    async (disposition) => {
      const ticket = createVoiceSwitchOutcomes().begin(caller, 'one');
      const settled = Promise.resolve(complete);
      ticket.observe({ id: 'batch', status: 'accepted', disposition, settled }, () => ({
        requestId: 'one',
        id: 'batch',
        status: 'superseded',
        terminalPhase: 'failed',
        collapsed: false,
        failedAxes: ['runtime:voice', 'model'],
        winners: { model: { requestId: 'private', revision: 2 } },
      }));
      expect(ticket.snapshot().switchOutcome.status).toBe(disposition === 'started' ? 'accepted' : disposition);
      await settled;
      expect(ticket.snapshot()).toEqual({
        requestId: 'one',
        switchOutcome: {
          id: 'batch',
          status: 'superseded',
          terminalPhase: 'failed',
          collapsed: false,
          failedAxes: ['model'],
        },
      });
    },
  );

  it('waits for collapsed settlement but takes idle unchanged results from runtime apply', async () => {
    const journal = createVoiceSwitchOutcomes();
    const idle = journal.begin(caller, 'idle');
    const collapsed = journal.begin(caller, 'collapse');
    const admission = { id: 'batch', status: 'unchanged' as const, settled: Promise.resolve(complete) };
    idle.observe(admission, () => undefined);
    collapsed.observe({ ...admission, collapsed: true }, () => undefined);
    collapsed.fail(); // The response failed, not the admitted switch.
    expect(collapsed.snapshot().switchOutcome.terminalPhase).toBeUndefined();
    await admission.settled;
    expect(collapsed.snapshot().switchOutcome).toMatchObject({ collapsed: true, terminalPhase: 'complete' });
    expect(idle.snapshot().switchOutcome.terminalPhase).toBeUndefined();
    idle.fail();
    expect(idle.snapshot().switchOutcome.terminalPhase).toBe('failed');
  });

  it('reports rejected settlement without exposing the error', async () => {
    const ticket = createVoiceSwitchOutcomes().begin(caller, 'one');
    const settled = Promise.reject(new Error('private'));
    ticket.observe({ id: 'batch', status: 'accepted', settled }, () => undefined);
    await expect(settled).rejects.toThrow('private');
    expect(ticket.snapshot().switchOutcome).toEqual({
      id: 'batch',
      status: 'accepted',
      terminalPhase: 'failed',
      collapsed: false,
      failedAxes: [],
    });
  });

  it('bounds history without evicting pending requests', () => {
    const journal = createVoiceSwitchOutcomes();
    const pending = journal.begin(caller, 'pending');
    for (let i = 0; i < 64; i++) journal.begin(caller, String(i)).fail();
    expect(() => journal.lookup(caller, '0')).toThrow();
    expect(pending.snapshot().requestId).toBe('pending');
  });
});

describe('negotiated Voice controls', () => {
  it('accepts correlation and output suppression only in V2', () => {
    for (const input of [
      { action: 'switch', mode: 'live', requestId: 'one' },
      { action: 'outcome', requestId: 'one' },
      { action: 'silenceOutput' },
      { action: 'unsilenceOutput' },
    ]) {
      expect(Check(voiceControlV2Method.input, input)).toBe(true);
      expect(Check(voiceControlMethod.input, input)).toBe(false);
    }
    expect(Check(voiceControlV2Method.input, { action: 'outcome' })).toBe(false);
    expect(Check(voiceControlV2Method.input, { action: 'switch', requestId: '' })).toBe(false);
    expect(Check(voiceControlMethod.input, { action: 'interrupt' })).toBe(true);
    const response = {
      state: 'active',
      mode: 'live',
      manual: 'off',
      muted: false,
      capabilities: voiceControlCapabilities,
      outputSuppressed: true,
      obligations: [],
      ...createVoiceSwitchOutcomes().begin(caller, 'one').snapshot(),
    };
    expect(Check(voiceControlV2Method.output, response)).toBe(true);
    expect(Check(voiceControlMethod.output, response)).toBe(false);
  });
});
