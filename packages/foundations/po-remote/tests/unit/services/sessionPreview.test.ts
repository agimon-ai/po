import { expect, it, vi } from 'vitest';

import { createSessionRemoteRuntime, type SessionRemoteHost } from '../../../src/exports/remoteContract';

const source = { kind: 'relay', orgId: 'org', hostId: 'host', generation: 1 } as const;
const scope = {
  orgId: 'org',
  workspaceId: 'ws',
  sessionId: 's',
  authority: 'issuer',
  actor: 'me',
  workspaceRevision: 'r',
  incarnation: 1,
};
const operation = { name: 'app', port: 5173, method: 'GET', path: '/devproxy/app/file?q=1' } as const;
const request = () =>
  new Request('https://po.test' + operation.path, { headers: { cookie: 'private', authorization: 'secret' } });
function fixture(patch: Record<string, unknown> = {}) {
  const grant = {
    ...scope,
    ...operation,
    trustClass: 'trusted-session',
    approvedOperation: 'remote.preview',
    expiresAt: Date.now() + 60000,
    ...patch,
  } as const;
  const transport = vi.fn(
    async () => new Response('preview', { headers: { 'set-cookie': 'attack', 'content-type': 'text/html' } }),
  );
  const host: SessionRemoteHost = {
    scope,
    source,
    targets: { find: () => ({ name: 'app', port: 5173, createdAt: 1 }) },
    reservedPorts: () => [],
    grant: () => grant,
    transport,
  };
  return {
    run: (request: Request, origin: Parameters<ReturnType<typeof createSessionRemoteRuntime>>[1]) =>
      createSessionRemoteRuntime(host)(request, origin, async () => true),
    transport,
    host,
  };
}

it('only sends the approved operation and streams a credential-free preview', async () => {
  const { run, transport } = fixture();
  const req = request();
  const result = await run(req, source);
  expect(await result.text()).toBe('preview');
  expect(transport).toHaveBeenCalledWith(operation, req.signal);
  expect(result.headers.get('set-cookie')).toBeNull();
  expect(result.headers.get('content-type')).toContain('text/plain');
});

it.each([
  { trustClass: 'untrusted-project' },
  { orgId: 'elsewhere' },
  { actor: 'other' },
  { sessionId: 'other' },
  { incarnation: 2 },
  { workspaceRevision: 'stale' },
  { expiresAt: 0 },
  { approvedOperation: 'command' },
  { port: 80 },
  { path: '/devproxy/app/' },
])('refuses mismatched grant %o', async (patch) => {
  const { run, transport } = fixture(patch);
  expect((await run(request(), source)).status).toBe(403);
  expect(transport).not.toHaveBeenCalled();
});

it('refuses changed relay, reserved port, mutations and revoked grants', async () => {
  const { run, transport, host } = fixture();
  expect((await run(request(), { ...source, generation: 2 })).status).toBe(403);
  expect((await run(request(), { ...source, orgId: 'other' })).status).toBe(403);
  expect((await run(new Request(request(), { method: 'POST' }), source)).status).toBe(403);
  host.reservedPorts = () => [5173];
  expect((await run(request(), source)).status).toBe(403);
  expect(transport).not.toHaveBeenCalled();
  host.reservedPorts = () => [];
  transport.mockImplementationOnce(async () => {
    host.grant = () => undefined;
    return new Response('private');
  });
  expect((await run(request(), source)).status).toBe(403);
});
