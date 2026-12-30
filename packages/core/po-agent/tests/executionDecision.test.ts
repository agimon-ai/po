import { expect, it } from 'vitest';

import { events, executionDecision, executionPhase, phases } from '../src/services/harness/executionDecision';

it('enforces lifecycle invariants in all 392 runtime transitions', () => {
  let count = 0;
  for (const phase of phases)
    for (const type of events)
      for (let flags = 0; flags < 8; flags++) {
        const matches = Boolean(flags & 1);
        const cancelled = Boolean(flags & 2);
        const eligible = Boolean(flags & 4);
        const live = ['preparing', 'requesting', 'tools'].includes(phase);
        const result = executionDecision(phase, { type, targetMatches: matches, cancelled, eligible });
        const check = expect(result, phase + ' ' + type + ' ' + flags);
        switch (type) {
          case 'send':
          case 'queue':
            check.toBe(phase === 'idle' ? 'start' : 'wait');
            break;
          case 'stop':
            check.toBe(matches && phase !== 'idle' ? 'abort' : 'reject');
            break;
          case 'admitSteer':
          case 'steer':
          case 'boundary':
            if (!live || cancelled || !matches) check.toBe('reject');
            else if (type === 'admitSteer') check.toBe('publishSteer');
            else if (type === 'boundary' && eligible) check.toBe('applySteer');
            else if (type === 'steer' && phase === 'requesting') check.toBe('signalRequest');
            else if (type === 'steer' && phase === 'preparing') check.toBe('armRequest');
            else check.toBe('wait');
            break;
          case 'stopBackground':
            check.toBe(phase === 'idle' ? 'abort' : 'reject');
        }
        count++;
      }
  expect(count).toBe(392);
});
it('derives execution from current facts, with cancellation ahead of stale invocation data', () => {
  expect(executionPhase(undefined, undefined, true, true)).toBe('idle');
  expect(executionPhase({}, 'request', false, false)).toBe('preparing');
  expect(executionPhase({}, 'request', true, false)).toBe('requesting');
  expect(executionPhase({}, 'tools', false, false)).toBe('tools');
  expect(executionPhase({}, 'afterTools', false, false)).toBe('tools');
  expect(executionPhase({}, 'yield', false, false)).toBe('deciding');
  expect(executionPhase({ afterRun: {} }, undefined, true, false)).toBe('draining');
  expect(executionPhase({}, 'request', true, true)).toBe('aborting');
});

it('rejects idle-only and busy-only conflicts and closed tasks', () => {
  expect(executionDecision('idle', { type: 'queue', whenIdle: 'reject' })).toBe('idleError');
  expect(executionDecision('tools', { type: 'send', whenBusy: 'reject' })).toBe('busyError');
  for (const taskStatus of ['terminal', 'completing'])
    expect(executionDecision('requesting', { type: 'steer', targetMatches: true, taskStatus })).toBe('reject');
});

it('rechecks authority facts even when the preceding decision matched', () => {
  const event = { type: 'admitSteer' as const, targetMatches: true, taskStatus: 'running' };
  expect(executionDecision('preparing', event)).toBe('publishSteer');
  expect(executionDecision('preparing', event)).toBe('publishSteer');
  event.taskStatus = 'completing';
  expect(executionDecision('preparing', event)).toBe('reject');
  expect(executionDecision('preparing', { ...event, taskStatus: 'running', targetMatches: false })).toBe('reject');
});
