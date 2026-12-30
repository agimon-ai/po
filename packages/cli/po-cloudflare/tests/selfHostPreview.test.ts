import { expect, it, vi } from 'vitest';
vi.mock('../src/composition/poOwnerObject', () => ({ OWNER_LOCKOUT_MS: 1, OWNER_SESSION_TTL_MS: 1 }));
vi.mock('../src/composition/poSessionObject', () => ({
  SESSION_ID_HEADER: 'x-po-session-id',
  SESSION_STARTER_HEADER: 'x-po-session-starter',
}));
const { ownerRequest } = await import('../src/composition/selfHost');

it('requires a verified owner before forwarding and rechecks after transport', async () => {
  const url = new URL('https://po.test/devproxy/app/');
  const verify = vi.fn(async () => true);
  const env = { PO_OWNER: { idFromName: () => 1, get: () => ({ verify }) } } as unknown as Parameters<
    typeof ownerRequest
  >[1];
  const request = new Request(url, { headers: { cookie: '__Host-po_owner=private' } });
  const scope = {
    authority: 'local',
    actor: 'owner',
    orgId: 'local',
    workspaceId: 'ws',
    sessionId: 's',
    workspaceRevision: 'r',
    incarnation: 1,
  };
  const transport = vi.fn(async () => new Response('private'));
  const run = () =>
    ownerRequest(request, env, url, 'token', {
      scope,
      source: { kind: 'owner' },
      targets: { find: () => ({ name: 'app', port: 5173, createdAt: 1 }) },
      reservedPorts: () => [],
      transport,
      grant: () => ({
        ...scope,
        name: 'app',
        port: 5173,
        path: '/devproxy/app/',
        method: 'GET',
        approvedOperation: 'remote.preview',
        trustClass: 'trusted-session',
        expiresAt: Date.now() + 1000,
      }),
    });
  expect((await ownerRequest(request, env, url, 'token')).status).toBe(501);
  verify.mockResolvedValueOnce(false);
  expect((await run()).status).toBe(401);
  expect(transport).not.toHaveBeenCalled();
  verify.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await run()).status).toBe(403);
  expect(await (await run()).text()).toBe('private');
});
