import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { expect, it, vi } from 'vitest';

vi.mock('virtual:po-capabilities', () => ({ default: {} }));
vi.mock('../src/composition/poSessionObject', () => ({}));
vi.mock('../src/composition/serverPackages', () => ({}));
vi.mock('virtual:po-host-entry', () => ({}));
vi.mock('virtual:po-plugin-catalog', () => ({ default: { layers: [] } }));
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

async function fixture() {
  const { PoNetworkObject } = await import('../src/composition/poNetworkObject');
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE cloud_role_transitions(id TEXT PRIMARY KEY,active INTEGER NOT NULL); INSERT INTO cloud_role_transitions(id,active) VALUES ('old',1)",
  );
  const queries: string[] = [];
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      queries.push(query);
      if (!args.length && query.includes(';')) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const idFromName = (id: string) => id;
  const values = new Map<string, unknown>();
  const tx = {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
    },
    setAlarm: vi.fn(),
    deleteAlarm: vi.fn(),
  };
  const ctx = {
    id: 'org',
    getWebSockets: () => [],
    storage: {
      sql,
      get: tx.get,
      transaction: (run: (state: typeof tx) => Promise<unknown>) => run(tx),
      sync: async () => {},
      transactionSync: (fn: () => unknown) => fn(),
    },
  } as unknown as ConstructorParameters<typeof PoNetworkObject>[0];
  let intent: { name?: string; coordinatorHome?: boolean } = {};
  const allocations: { workspaceId: string }[] = [];
  const home = {
    fetch: async () => Response.json({ user: { id: 'person' } }),
    orgRole: async () => 'owner',
    sessionIncarnation: async () => 1,
    isWorkspaceAllocatedToOrg: async () => true,
    drainProvisioning: vi.fn(),
    listOrgWorkspaces: async () => allocations,
    allocateWorkspace: vi.fn(
      async (_subject: string, orgId: string, input: { name?: string; coordinatorHome?: boolean }) => {
        if (allocations.length >= 100) return { error: 'workspace-limit' } as const;
        intent = input;
        const workspaceId = input.coordinatorHome ? 'home' : allocations.length ? 'ws-' + allocations.length : 'ws';
        allocations.push({ workspaceId });
        return { orgId, workspaceId, created: true, provisioningJobId: 'job' };
      },
    ),
    materializeWorkspaceAllocation: vi.fn(async ({ orgId, workspaceId }: { orgId: string; workspaceId: string }) => {
      await network.materializeWorkspace({ orgId, workspaceId, ...intent });
    }),
  };
  const prepare = vi.fn(async () => true);
  const env = {
    PO_NETWORKS: { idFromName },
    PO_SESSIONS: {
      idFromName,
      get: () => ({
        sessionLevel: async (_caller: unknown, _workspace: string, id: string) => (id === 'hidden' ? 'none' : 'own'),
        purgeTenantSession: async () => {},
        prepareCoordinatorRole: prepare,
        finishCoordinatorRole: async () => {},
      }),
    },
    PO_IDENTITY_ISSUER: 'https://issuer.example',
    PO_IDENTITY: { idFromName, get: () => home },
  } as unknown as ConstructorParameters<typeof PoNetworkObject>[1];
  const restart = () => new PoNetworkObject(ctx, env);
  const network = restart();
  const request = (path: string, body?: object) =>
    network.fetch(
      new Request('https://issuer.example/api/' + path, {
        headers: { 'x-po-org': 'org', cookie: 'user=1' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      }),
    );
  return { db, network, request, queries, home, restart, prepare };
}

it('recovers legacy fences only once and joins both summary projections in one read', async () => {
  const { db, restart, request, queries, home } = await fixture();
  expect(db.prepare('SELECT active,updated_at FROM cloud_role_transitions').get()).toEqual({
    active: 0,
    updated_at: expect.any(Number),
  });
  db.exec('UPDATE cloud_role_transitions SET updated_at=123');
  restart();
  expect(db.prepare('SELECT updated_at FROM cloud_role_transitions').get()).toEqual({ updated_at: 123 });
  db.exec(`INSERT INTO cloud_sessions(id,workspace,name,created) VALUES ('a','ws','A','1'),('b','ws','B','2'),('other','else','Other','3');
    INSERT INTO cloud_sessions(id,workspace,name,created) VALUES ('hidden','ws','Hidden','4');
    INSERT INTO cloud_coordinator_roles(session,workspace) VALUES ('a','ws');
    INSERT INTO cloud_session_attention(session,approvals,awaiting) VALUES ('a',2,1);`);
  queries.length = 0;
  const sessions = (await (await request('workspaces/ws/sessions')).json()) as { sessions: unknown[] };
  expect(sessions.sessions).toEqual([
    expect.objectContaining({
      id: 'a',
      sessionProvenance: 'coordinator',
      pendingApprovalCount: 2,
      awaitingInput: true,
    }),
    expect.objectContaining({ id: 'b', awaitingInput: false }),
  ]);
  expect(queries.filter((q) => /cloud_sessions|cloud_coordinator_roles|cloud_session_attention/.test(q))).toHaveLength(
    1,
  );
  expect(await (await request('workspaces/ws/sessions/a')).json()).toEqual(sessions.sessions[0]);
  const role = await request('workspaces/ws/sessions/a/role', { coordinator: false });
  expect(role.status).toBe(204);
  const completed = db.prepare("SELECT active,updated_at FROM cloud_role_transitions WHERE id<>'old'").get();
  expect(completed?.active).toBe(0);
  expect(completed?.updated_at).toBeGreaterThan(123);
  expect(home.drainProvisioning).not.toHaveBeenCalled();
  db.close();
});

it('targets only the allocated job and preserves Home creation on deferred delivery and replay', async () => {
  const { db, request, home, network } = await fixture();
  const created = await request('workspaces', { name: 'Named' });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ workspace: { id: 'ws', name: 'Named' } });
  expect(home.materializeWorkspaceAllocation).toHaveBeenCalledWith({ orgId: 'org', workspaceId: 'ws', jobId: 'job' });
  home.materializeWorkspaceAllocation.mockRejectedValueOnce(new Error('offline'));
  expect((await request('coordinators/home', {})).status).toBe(202);
  expect(home.allocateWorkspace).toHaveBeenLastCalledWith('person', 'org', { name: 'Home', coordinatorHome: true });
  const payload = { orgId: 'org', workspaceId: 'home', name: 'Home', coordinatorHome: true };
  await network.materializeWorkspace(payload);
  await network.materializeWorkspace(payload);
  expect(db.prepare('SELECT name FROM cloud_sessions').all()).toEqual([{ name: 'Coordinator' }]);
  expect((await request('coordinators/home', {})).status).toBe(200);
  expect(home.allocateWorkspace).toHaveBeenCalledTimes(2);
  db.exec('DELETE FROM cloud_coordinator_roles');
  await network.materializeWorkspace(payload);
  expect(db.prepare('SELECT session FROM cloud_coordinator_roles').all()).toEqual([]);
  expect(home.drainProvisioning).not.toHaveBeenCalled();
  db.close();
});

it('reports a deferred workspace by id and creates only one immediate Home', async () => {
  const { db, request, home } = await fixture();
  home.materializeWorkspaceAllocation.mockRejectedValueOnce(new Error('offline'));
  const response = await request('workspaces', { name: 'Deferred' });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ pending: true, workspaceId: 'ws' });
  expect(home.allocateWorkspace).toHaveBeenCalledWith('person', 'org', { name: 'Deferred' });
  const created = await request('coordinators/home', {});
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ created: true });
  expect((await request('coordinators/home', {})).status).toBe(200);
  expect(db.prepare('SELECT name FROM cloud_workspaces').all()).toEqual([{ name: 'Home' }]);
  db.close();
});

it('returns 429 on durable exhaustion even when every allocation is still pending', async () => {
  const { db, request, home } = await fixture();
  home.materializeWorkspaceAllocation.mockRejectedValue(new Error('offline'));
  for (let i = 0; i < 100; i++) expect((await request('workspaces', {})).status).toBe(202);
  const refused = await request('workspaces', {});
  expect(refused.status).toBe(429);
  expect(await refused.text()).toBe('workspace limit reached');
  expect((await request('coordinators/home', {})).status).toBe(429);
  expect(home.materializeWorkspaceAllocation).toHaveBeenCalledTimes(100);
  expect(db.prepare('SELECT id FROM cloud_workspaces').all()).toEqual([]);
  const { workspaces } = (await (await request('workspaces')).json()) as { workspaces: unknown[] };
  expect(workspaces).toHaveLength(100);
  expect(workspaces[0]).toMatchObject({ id: 'ws', name: 'ws' });
  expect(home.drainProvisioning).not.toHaveBeenCalled();
  db.close();
});
it('rechecks audit membership and scrubs child attribution on permanent directory deletion', async () => {
  const { network, home, request, restart, db } = await fixture();
  await request('workspaces', { name: 'Shared' });
  const create = async () => {
    const response = await request('workspaces/ws/sessions', {});
    expect(response.status).toBe(201);
    const { sessionId } = (await response.json()) as { sessionId: string };
    return { org: 'org', workspaceId: 'ws', sessionId, orgIncarnation: 1 };
  };
  const first = await create();
  const second = await create();
  const query = {
    partition: 'workspace:ws',
    resource: { kind: 'workspace.file', scope: 'ws', id: 'test.txt' },
    limit: 10,
  };
  await network.auditAppend(first, {
    ...query,
    entryId: 'entry',
    mutationKey: 'mutation',
    action: 'update',
    producer: 'file',
    occurredAt: Date.now(),
    actor: { kind: 'assistant', sessionId: 'child', runId: 'child', parentSessionId: first.sessionId },
  });
  const cold = restart();
  expect((await cold.auditHistory(second, query)).entries[0]?.actor).toMatchObject({ runId: 'child' });
  await expect(cold.auditHistory({ ...second, orgIncarnation: 2 }, query)).rejects.toThrow(/membership/);
  home.sessionIncarnation = async () => 2;
  await expect(cold.auditHistory(first, query)).rejects.toThrow(/membership/);
  const response = await cold.fetch(
    new Request('https://issuer.example/api/workspaces/ws/sessions/' + first.sessionId, {
      method: 'DELETE',
      headers: { 'x-po-org': 'org', cookie: 'user=1' },
    }),
  );
  expect(response.status).toBe(204);
  expect(db.prepare('SELECT kind,run_id,parent_session_id FROM cloud_audit_trail_actors').get()).toEqual({
    kind: 'unknown',
    run_id: null,
    parent_session_id: null,
  });
  db.close();
});

it('projects all role transitions and preserves only continuous assistant settings', async () => {
  const { db, request, network, prepare } = await fixture();
  db.exec("INSERT INTO cloud_sessions VALUES ('a','ws','A','1'),('b','ws','B','2'),('hidden','ws','Hidden','3')");
  const role = async (id: string, coordinator: boolean, assistant?: unknown, status = 204) => {
    expect((await request('workspaces/ws/sessions/' + id + '/role', { coordinator, assistant })).status).toBe(status);
  };
  const read = async (id: string, coordinator: boolean, assistant: boolean) => {
    const summary = (await (await request('workspaces/ws/sessions/' + id)).json()) as {
      sessionProvenance?: string;
      bot?: object;
    };
    expect(summary.sessionProvenance).toBe(coordinator ? 'coordinator' : undefined);
    expect(summary.bot).toEqual(assistant ? {} : undefined);
    const state = await network.coordinatorSession('org', 'ws', id);
    expect(state.coordinator).toBe(coordinator);
    expect(Boolean(state.assistantEpoch)).toBe(assistant);
    return state.assistantEpoch;
  };
  await role('hidden', false, true, 404);
  await role('a', true, 'yes', 400);
  await role('a', false, null, 400);
  await read('a', false, false);
  await role('a', true, false);
  const epoch = await read('a', true, true);
  await role('b', false, true);
  await read('b', false, true);
  await role('b', false, false);
  await read('b', false, false);
  expect(await read('a', true, true)).toBe(epoch);
  await role('a', false, true);
  expect(await read('a', false, true)).toBe(epoch);
  await role('a', true);
  expect(await read('a', true, true)).toBe(epoch);
  prepare.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await role('b', true, undefined, 409);
  expect(await read('a', true, true)).toBe(epoch);
  await read('b', false, false);
  await role('b', true);
  await read('a', false, false);
  await read('b', true, true);
  await role('b', false);
  await read('b', false, false);
  await role('a', false, true);
  expect(await read('a', false, true)).not.toBe(epoch);
  db.close();
});
