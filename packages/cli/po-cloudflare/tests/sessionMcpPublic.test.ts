import { describe, expect, it, vi } from 'vitest';

// The Durable Object modules pull in build-time virtual catalogs; the gate reads only their constants.
vi.mock('../src/composition/poOwnerObject', () => ({ OWNER_LOCKOUT_MS: 1, OWNER_SESSION_TTL_MS: 1 }));
vi.mock('../src/composition/poSessionObject', () => ({
  SESSION_ID_HEADER: 'x-po-session-id',
  SESSION_STARTER_HEADER: 'x-po-session-starter',
}));

const { publicSessionMcpRequest } = await import('../src/composition/selfHost');
type Env = Parameters<typeof publicSessionMcpRequest>[1];

const MCP = '/api/workspaces/ws/sessions/s1/mcp';

/** The four bindings the public gate reads: the owner's session lookup and the session object it forwards to. */
function env(overrides: Record<string, unknown> = {}) {
  const forwarded: Request[] = [];
  const named: string[] = [];
  const value = {
    PO_ATTACH_TOKEN: 'x'.repeat(32),
    PO_OWNER: {
      idFromName: (name: string) => name,
      get: () => ({ getSession: async (workspace: string, session: string) => workspace === 'ws' && session === 's1' }),
    },
    PO_SESSIONS: {
      idFromName: (name: string) => {
        named.push(name);
        return name;
      },
      get: () => ({
        fetch: async (request: Request) => {
          forwarded.push(request);
          return new Response('forwarded');
        },
      }),
    },
    ...overrides,
  } as unknown as Env;
  return { value, forwarded, named };
}

const call = (target: Env, path: string, init?: RequestInit) => {
  const url = new URL(`https://self.example${path}`);
  return publicSessionMcpRequest(new Request(url, init), target, url);
};

describe('the self-hosted Worker public Session MCP gate', () => {
  it('forwards the MCP endpoint to its session object, stripping caller authority', async () => {
    const { value, forwarded, named } = env();
    const response = await call(value, MCP, {
      method: 'POST',
      headers: { cookie: 'owner=1', 'x-po-token': 't', 'x-po-mcp-csrf': '1', authorization: 'Bearer mcp' },
    });
    expect(await response?.text()).toBe('forwarded');
    expect(named).toEqual(['ws/s1']);
    const headers = forwarded[0]!.headers;
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('x-po-token')).toBeNull();
    expect(headers.get('x-po-mcp-csrf')).toBe('1');
    expect(headers.get('authorization')).toBe('Bearer mcp');
    expect(headers.get('x-po-session-id')).toBe('s1');
    expect(headers.get('x-po-cloud-workspace')).toBe('ws');
    expect(headers.get('x-po-public-session-mcp')).toBe('1');
  });

  it('forwards the session-scoped OAuth endpoints', async () => {
    const { value, forwarded } = env();
    await call(value, `${MCP}/oauth/token`, { method: 'POST' });
    expect(forwarded).toHaveLength(1);
  });

  it('leaves management routes, signed-in Cloud and a Worker without an attach token to owner admission', async () => {
    expect(await call(env().value, `${MCP}/clients`)).toBeUndefined();
    expect(await call(env({ PO_CLOUD_MODE: 'signed-in' }).value, MCP, { method: 'POST' })).toBeUndefined();
    expect(await call(env({ PO_ATTACH_TOKEN: undefined }).value, MCP, { method: 'POST' })).toBeUndefined();
  });

  it('refuses a query token and an unknown session', async () => {
    expect((await call(env().value, `${MCP}?token=t`, { method: 'POST' }))?.status).toBe(403);
    const missing = await call(env().value, '/api/workspaces/ws/sessions/other/mcp', { method: 'POST' });
    expect(missing?.status).toBe(404);
  });
});
