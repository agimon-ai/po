import { describe, expect, it } from 'vitest';

import { homeRequestFocus, localHomeRequest, resolveHomeAttentionTarget } from '../../src/web/lib/homeAttention';
import { resolveOrgActionTarget } from '../../src/web/lib/resolveOrgActionTarget';

const hostId = '11111111-1111-1111-1111-111111111111';
const otherHost = '22222222-2222-2222-2222-222222222222';
const sessionId = `${hostId}/notes`;
const requestId = 'Ask:/A%2Fb #7';
const target = { hostId, sessionId, requestId };
const session = { sessionId, authorized: true, pendingRequestIds: ['other', requestId] };

describe('resolveHomeAttentionTarget', () => {
  it('selects only the exact opaque pending ID in the authorized session', () => {
    expect(resolveHomeAttentionTarget(target, session)).toEqual({ status: 'pending', sessionId, requestId });
  });

  it('never substitutes another request or discloses remaining IDs after resolution', () => {
    for (const pendingRequestIds of [[], ['other', requestId.toLowerCase(), decodeURIComponent(requestId)]]) {
      expect(resolveHomeAttentionTarget(target, { ...session, pendingRequestIds })).toEqual({
        status: 'resolved-elsewhere',
      });
    }
  });

  it('requires matching host qualification and session even for identical local names', () => {
    const unavailable = { status: 'unavailable' };
    for (const id of ['notes', 'invalid/notes', otherHost + '/notes']) {
      expect(resolveHomeAttentionTarget({ ...target, sessionId: id }, { ...session, sessionId: id })).toEqual(
        unavailable,
      );
    }
    for (const id of [otherHost + '/notes', hostId + '/other']) {
      expect(resolveHomeAttentionTarget(target, { ...session, sessionId: id })).toEqual(unavailable);
    }
    expect(resolveHomeAttentionTarget({ ...target, requestId: '' }, session)).toEqual(unavailable);
  });

  it('does not inspect requests without authority or confuse unknown state with resolution', () => {
    const denied = {
      sessionId,
      authorized: false,
      get pendingRequestIds(): never {
        throw new Error('unauthorized lookup');
      },
    };
    for (const current of [undefined, denied, { sessionId, authorized: true }]) {
      expect(resolveHomeAttentionTarget(target, current)).toEqual({ status: 'unavailable' });
    }
  });
});

describe('Home approval fill routing', () => {
  const entry = { summary: { id: sessionId }, canInteract: true, attach: 'attached' as const };
  const sessions = { [sessionId]: entry, [otherHost + '/notes']: { ...entry, summary: { id: otherHost + '/notes' } } };
  it('binds web local keys and phone qualified keys without borrowing authority', () => {
    const web = homeRequestFocus(sessions, hostId);
    const phone = homeRequestFocus(sessions);
    expect(web('notes', requestId, ['next', requestId])).toBe('pending');
    expect(web(otherHost + '/notes', requestId, [requestId])).toBe('unavailable');
    expect(phone('notes', requestId, [requestId])).toBe('unavailable');
    expect(phone(sessionId, requestId)).toBe('unavailable');
    expect(phone(sessionId, requestId, ['next'])).toBe('resolved-elsewhere');
    expect(phone(otherHost + '/notes', requestId, [requestId])).toBe('pending');
  });
  it('rejects observers, lost connections and stale identity even with matching cards', () => {
    for (const change of [
      { canInteract: false },
      { attach: 'offline' as const },
      { summary: { id: otherHost + '/notes' } },
    ]) {
      const resolve = homeRequestFocus({ [sessionId]: { ...entry, ...change } });
      expect(resolve(sessionId, requestId, [requestId])).toBe('unavailable');
    }
  });
});

it('opens Office Mac / Outback / Build B only in the owning host fill', () => {
  const sessionId = hostId + '/build';
  const workspaceId = hostId + '/outback';
  const target = { hostId, sessionId, workspaceId, requestId: 'B', revision: 3 };
  const entry = { summary: { id: sessionId, workspaceId }, canInteract: true, attach: 'attached' };
  const sessions = { [sessionId]: entry };
  expect(localHomeRequest(target, sessions, hostId)).toEqual({
    sessionId: 'build',
    workspaceId: 'outback',
    requestId: 'B',
    revision: 3,
  });
  expect(localHomeRequest(target, sessions, otherHost)).toBeUndefined();
  expect(localHomeRequest({ ...target, workspaceId: otherHost + '/outback' }, sessions, hostId)).toBeUndefined();
  expect(localHomeRequest({ ...target, revision: 0 }, sessions, hostId)).toBeUndefined();
  for (const change of [
    { attach: 'offline' },
    { canInteract: false },
    { summary: { id: sessionId, workspaceId: hostId + '/other' } },
  ]) {
    const changed = { [sessionId]: { ...entry, ...change } };
    expect(localHomeRequest(target, changed, hostId)).toBeUndefined();
    expect(homeRequestFocus(changed, hostId)('build', 'B', ['A', 'B'], 'outback')).toBe('unavailable');
  }
});

it('resolves only host-local chart references under current session authority', () => {
  const workspaceId = hostId + '/studio';
  const entry = { summary: { id: sessionId, workspaceId }, canInteract: true, attach: 'live' };
  const sessions = { [sessionId]: entry };
  const ref = {
    kind: 'user_feedback',
    sessionId: 'notes',
    id: requestId,
    title: 'Publish?',
    expectedRevision: 7,
    canResolve: true,
  } as const;
  expect(resolveOrgActionTarget(hostId, ref, sessions)).toEqual({
    kind: 'home',
    intent: { ...target, kind: ref.kind, workspaceId, revision: 7 },
  });
  for (const kind of ['approval', 'user_feedback', 'blocker'] as const) {
    expect(resolveOrgActionTarget(hostId, { ...ref, kind, canResolve: false }, sessions)).toEqual({
      kind: 'home',
      intent: { ...target, kind, workspaceId, revision: 7 },
    });
  }
  expect(resolveOrgActionTarget(hostId, { ...ref, kind: 'delegation', taskId: 'task' }, sessions)).toEqual({
    kind: 'session',
    sessionId,
  });
  expect(resolveOrgActionTarget(hostId, { kind: 'measurement_unavailable', positionId: 'p', count: 1 }, {})).toEqual({
    kind: 'none',
  });
  const unavailable = { kind: 'unavailable' };
  expect(resolveOrgActionTarget(hostId, ref, {})).toEqual(unavailable);
  expect(resolveOrgActionTarget(otherHost, ref, sessions)).toEqual(unavailable);
  expect(resolveOrgActionTarget(hostId, { ...ref, sessionId: otherHost + '/notes' }, sessions)).toEqual(unavailable);
  expect(resolveOrgActionTarget(hostId, ref, { [sessionId]: { ...entry, canInteract: false } })).toEqual(unavailable);
});
