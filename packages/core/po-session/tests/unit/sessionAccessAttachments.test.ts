import { expect, it } from 'vitest';

import { memberRouteNeed } from '../../src/exports/access';

it('requires interaction rights for recovery inspection and repair', () => {
  const route = '/api/workspaces/w/sessions/s/recovery';
  for (const method of ['GET', 'POST'])
    expect(memberRouteNeed(method, route)).toEqual({ kind: 'session', sessionId: 's', level: 'interact' });
  expect(memberRouteNeed('DELETE', route)).toEqual({ kind: 'deny' });
});

const ROUTE = '/api/workspaces/w/sessions/s/attachments';

it('lets viewers read attachments while uploads need interact access', () => {
  expect(memberRouteNeed('GET', ROUTE)).toEqual({ kind: 'session', sessionId: 's', level: 'view' });
  expect(memberRouteNeed('POST', ROUTE)).toEqual({ kind: 'session', sessionId: 's', level: 'interact' });
  expect(memberRouteNeed('DELETE', ROUTE)).toEqual({ kind: 'deny' });
});

it('allows viewers to read but never mutate the session sidebar', () => {
  const route = '/api/workspaces/w/sessions/s/sidebar';
  expect(memberRouteNeed('GET', route)).toEqual({ kind: 'session', sessionId: 's', level: 'view' });
  expect(memberRouteNeed('POST', route)).toEqual({ kind: 'deny' });
});

it('permits only a viewer GET for a stopped session summary', () => {
  const route = '/api/workspaces/w/sessions/s/summary';
  expect(memberRouteNeed('GET', route)).toEqual({ kind: 'session', sessionId: 's', level: 'view' });
  for (const method of ['HEAD', 'PUT', 'POST', 'DELETE'])
    expect(memberRouteNeed(method, route)).toEqual({ kind: 'deny' });
});
