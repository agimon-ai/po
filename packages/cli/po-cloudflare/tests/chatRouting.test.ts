import { expect, it } from 'vitest';

import { cloudProof, cloudRoute } from '../src/composition/cloudRouting';

const base = 'https://cloud.example/api/workspaces/work/sessions/s/';
const token = 'e30.' + btoa(JSON.stringify({ org: 'team' })) + '.signature';
const headers = { authorization: 'Bearer ' + token };

it('binds chat operations to the workspace, session and exact method', () => {
  for (const action of ['join', 'read', 'observe', 'attachment', 'post']) {
    const method = action === 'join' ? 'GET' : 'POST';
    const request = new Request(base + 'chat/' + action, { method, headers });
    const route = cloudRoute(request)!;
    expect(cloudProof(request, route)).toMatchObject({
      org: 'team',
      workspaceId: 'work',
      sessionId: 's',
      operation: 'chat.' + action,
      token,
    });
    expect(
      cloudRoute(new Request(request.url, { method: method === 'GET' ? 'POST' : 'GET', headers })),
    ).toBeUndefined();
  }
});

it('does not let a cookie, path alias or query authorize a new sharing operation', () => {
  for (const suffix of ['access', 'chat/join']) {
    expect(
      cloudRoute(new Request(base + suffix, { headers: { cookie: 'session=1', 'x-po-org': 'team' } })),
    ).toBeUndefined();
    expect(cloudRoute(new Request(base + suffix + '?as=owner', { headers }))).toBeUndefined();
    expect(cloudRoute(new Request(base.replace('/s/', '/s%2Fa/') + suffix, { headers }))).toBeUndefined();
  }
  expect(cloudRoute(new Request(base + 'access', { method: 'PUT', headers }))?.operation).toBe('PUT:session-access');
});

it('routes default-thinking, model-tiers and model-health under provider routes', () => {
  const origin = 'https://cloud.example/api/plugins/po/';
  for (const [method, path] of [
    ['GET', 'default-thinking'],
    ['PUT', 'default-thinking'],
    ['GET', 'default-tier'],
    ['PUT', 'default-tier'],
    ['GET', 'model-tiers'],
    ['PUT', 'model-tiers'],
    ['GET', 'model-health'],
    ['DELETE', 'model-health'],
  ] as const) {
    expect(cloudRoute(new Request(origin + path, { method, headers }))?.operation).toBe(method + ':providers');
  }
});
