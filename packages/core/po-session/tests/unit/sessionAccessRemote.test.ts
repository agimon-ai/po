import { expect, it } from 'vitest';

import {
  createSessionAccess,
  memberRouteNeed,
  remoteChatNeed,
  remoteChatRoute,
  sessionOfRoute,
} from '../../src/exports/access';

const caller = { principal: { issuer: 'issuer', subject: 'participant' }, org: 'team', device: { keyId: 'key' } };

it('never falls back to host for missing, delegated or incomplete federation identity', () => {
  const access = createSessionAccess({
    teamMode: () => false,
    starter: () => null,
    share: () => undefined,
    member: () => true,
  });
  for (const invalid of [
    undefined,
    {},
    { ...caller, org: ' ' },
    { ...caller, via: { callingHostId: 'h', grantId: 'g' } },
  ])
    expect(access.remoteActor(invalid)).toEqual({ kind: 'refused' });
});

it('binds grants to issuer and org, rechecking share and membership after join', () => {
  let member = true;
  let interact = ['participant'];
  const access = createSessionAccess({
    teamMode: () => true,
    member: () => member,
    starter: () => ({ issuer: 'issuer', subject: 'owner', org: 'team' }),
    share: () => ({ visibility: 'private', view: ['participant'], interact }),
  });
  const via = { callingHostId: 'peer', grantId: 'grant' };
  const delegated = { ...caller, via };
  const actor = access.remoteActor(delegated, 'verified-chat');
  expect(actor).toEqual(access.remoteActor(caller));
  expect(access.remoteActor(delegated).kind).toBe('refused');
  for (const invalid of [
    { ...via, callingHostId: '' },
    { ...via, grantId: ' ' },
  ])
    expect(access.remoteActor({ ...caller, via: invalid }, 'verified-chat').kind).toBe('refused');
  expect(actor).toEqual({ kind: 'member', ...caller.principal, org: caller.org });
  expect(access.level(actor, 's')).toBe('interact');
  expect(access.level(access.remoteActor({ ...caller, org: 'other' }), 's')).toBe('none');
  expect(
    access.level(access.remoteActor({ ...caller, principal: { issuer: 'other', subject: 'participant' } }), 's'),
  ).toBe('none');
  interact = [];
  expect(access.level(actor, 's')).toBe('view');
  member = false;
  expect(access.remoteActor(delegated, 'verified-chat').kind).toBe('refused');
  expect(access.current(actor)).toBe(false);
  expect(access.level(actor, 's')).toBe('none');
  expect(access.remoteActor(caller)).toEqual({ kind: 'refused' });
});

it('limits remote chat to reads and attributed posts', () => {
  for (const operation of ['join', 'read', 'attachment', 'observe']) expect(remoteChatNeed(operation)).toBe('view');
  expect(remoteChatNeed('post')).toBe('interact');
  for (const operation of ['restart', 'prompt', 'approve', 'share', 'constructor'])
    expect(remoteChatNeed(operation)).toBeUndefined();
});

it('binds chat actions to exact methods and unambiguous locations', () => {
  const route = (method: string, path: string) =>
    remoteChatRoute(method, new URL('https://host/api/workspaces/w/sessions/' + path));
  expect(route('GET', 's/chat/join')).toEqual({ workspaceId: 'w', sessionId: 's', operation: 'join', need: 'view' });
  for (const operation of ['read', 'observe', 'attachment', 'post']) {
    expect(route('POST', 's/chat/' + operation)?.operation).toBe(operation);
    expect(route('GET', 's/chat/' + operation)).toBeUndefined();
  }
  for (const path of ['s/chat/post?actor=p', 's/chat/post/extra', '%2F/chat/read', '%e0/chat/read', 's/chat/approve'])
    expect(route('POST', path)).toBeUndefined();
});

it('denies a teammate every path whose ids cannot be read, and names no session for it', () => {
  for (const path of [
    '/api/workspaces/%ZZ',
    '/api/workspaces/%ZZ/sessions',
    '/api/workspaces/%ZZ/sessions/s',
    '/api/workspaces/w/sessions/%ZZ/transcript',
    '/api/plugins/space/sessions/%ZZ/preview',
  ]) {
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
      expect(memberRouteNeed(method, path), `${method} ${path}`).toEqual({ kind: 'deny' });
    expect(sessionOfRoute(path), path).toBeUndefined();
  }
  expect(sessionOfRoute('/api/workspaces/w/sessions/%2541/file')).toBe('%41');
});

it('never treats malformed account admissions as local and preserves named-reader ACLs', () => {
  let team = false;
  const access = createSessionAccess({
    teamMode: () => team,
    member: () => true,
    starter: (id) => (id === 'unattributed' ? undefined : { issuer: 'issuer', subject: 'other', org: 'team' }),
    share: () => ({ visibility: 'private', view: ['participant'], interact: [] }),
  });
  const headers = new Headers({
    'x-po-api-caller-account-relay': 'invalid',
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': 'device',
    'x-po-api-caller-step-up': 'unavailable',
    'x-po-api-caller-access': 'member',
  });
  expect(access.actorFrom(headers)).toEqual({ kind: 'refused' });
  headers.set(
    'x-po-api-caller-account-relay',
    JSON.stringify({
      ...caller.principal,
      org: caller.org,
      protocolVersion: 1,
      deviceAdmissionId: 'device',
      hostId: 'host',
      enrollmentGeneration: '1',
      linkBinding: 'link',
      grantEpoch: '1',
    }),
  );
  const person = access.actorFrom(headers);
  expect(person).toEqual({ kind: 'host', person: { ...caller.principal, org: caller.org } });
  expect(access.level(person, 'private')).toBe('view');
  team = true;
  expect(access.level(access.actorFrom(headers), 'unattributed')).toBe('none');
  expect(access.level(access.actorFrom(headers), 'private')).toBe('view');
});
