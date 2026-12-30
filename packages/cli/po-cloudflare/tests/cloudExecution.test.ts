import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import type { ExecutionProbe, ExecutionReceipt } from '@agimon-ai/po-core/sharedModels';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import {
  cloudExecutionGrant,
  cloudExecutionJournal,
  cloudExecutionStart,
  cloudExecutionRecorded,
  mountedCloudExecution,
  type CloudExecutionContext,
} from '../src/composition/cloudExecution';
import { cloudRoute, cloudProof } from '../src/composition/cloudRouting';
import { fileFixture } from './support/fileFixture';

const host = { networkId: 'mesh', hostId: 'target' };
const owner = { issuer: 'issuer', subject: 'owner' };
const caller = {
  principal: owner,
  org: 'mesh',
  device: { keyId: 'key' },
  via: { callingHostId: 'source', grantId: 'grant' },
};
function context(operation: CloudExecutionContext['operation'], sessionId = 'source'): CloudExecutionContext {
  return {
    caller,
    host,
    operation,
    workspaceId: 'w',
    coordinatorId: 'coordinator',
    grant: {
      tag: 'po/grant/v1',
      signature: 'fixture',
      payload: {
        ...owner,
        networkId: 'mesh',
        workspaceId: 'w',
        grantId: 'grant',
        deviceKeyId: 'key',
        callingHostId: 'source',
        targetHostId: 'target',
        issuedAt: 1,
        expiresAt: 10000,
        notBefore: 1,
        redelegable: false,
        operations: ['execution.' + operation],
        constraints: { package: '@agimon-ai/po-network', sessionId, parentGeneration: 1 },
      },
    },
  };
}
const session = {
  kind: 'session',
  workspaceId: 'w',
  name: 'Review',
  brief: 'Check it',
  placement: { mode: 'auto' },
  attemptId: 'attempt',
};
const workflow = {
  kind: 'workflow',
  workspaceId: 'w',
  definition: { source: 'project', key: 'report' },
  revision: 'rev',
  placement: { mode: 'auto' },
  attemptId: 'attempt',
};
const databases: ReturnType<typeof fromSqliteDatabase>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});
async function fixture(
  mounted = false,
  network?: ReturnType<typeof fromSqliteDatabase>,
  coordinatorId = 'coordinator',
) {
  const db = network ?? fromSqliteDatabase(await createNodePlatform().sqlite.open(':memory:', BACKGROUND_CONTEXT));
  if (!network) databases.push(db);
  const sessions = new Set<string>();
  const prompt = vi.fn(async () => {});
  const start = vi.fn(async (id: string, _name: string, _brief: string) => {
    sessions.add(id);
    await prompt();
  });
  const consent = vi.fn(async () => true);
  const spend = vi.fn(async () => true);
  const approvals = {
    submit: vi.fn(async () => ({ id: 'decision' })),
    registerExecutor: () => () => {},
    checkHookGrants: async () => [true],
    commitHookGrants: spend,
  };
  const run = { runId: 'run', runKey: 'key', ownerSessionId: 'owner', registryWorkspace: 'w' };
  const commit = vi.fn(async ({ attemptId }: { attemptId: string }): Promise<ExecutionReceipt> => ({
    attemptId,
    state: 'registered',
    generation: 2,
    ref: { kind: 'workflow', target: { ...host, sessionId: 'owner', workspaceId: 'w' }, run },
  }));
  const control = vi.fn(async () => {});
  const recover = vi.fn(async (_id: string): Promise<ExecutionReceipt | undefined> => undefined);
  const destination = () => ({
    commit,
    recover,
    compatible: async (input: ExecutionProbe) => input.kind === 'workflow' && input.revision === 'rev',
    runtime: { control, observe: async () => ({ events: ['event'] }) },
  });
  const mount = {
    current: () => true,
    approvals,
    start,
    admissions: mounted ? { destination } : undefined,
  };
  const send = async (
    operation: CloudExecutionContext['operation'],
    input: unknown,
    sessionId = 'source',
    readiness = false,
  ) => {
    const verified = { ...context(operation, sessionId), coordinatorId };
    if (readiness) verified.grant.payload.expiresAt = Date.now() + 60000;
    const result = await mountedCloudExecution(
      verified,
      { sessionId, parentGeneration: 1, input, ...(readiness ? { readiness: true } : {}) },
      {
        ...mount,
        discoveryEnabled: true,
        capacity: async () => true,
        journal: await cloudExecutionJournal(db, verified),
        authorized: consent,
        recorded: async (id) => sessions.has(id),
      },
    );
    return Response.json(result.body, { status: result.status });
  };
  return { db, send, start, prompt, consent, spend, commit, recover, control, approvals };
}
it('reserves once across duplicate deliveries and reconciles a lost prompt response without a second session', async () => {
  const { send, start, prompt, spend, approvals } = await fixture();
  prompt.mockRejectedValueOnce(new Error('secret-canary'));
  const responses = await Promise.all([send('admit', session), send('admit', session)]);
  for (const response of responses) expect(await response.text()).not.toContain('secret-canary');
  expect(start).toHaveBeenCalledTimes(1);
  expect(spend).toHaveBeenCalledTimes(1);
  expect(approvals.submit).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(expect.stringMatching(/^remote-/), 'Review', 'Check it');
  expect(await (await send('read', 'attempt')).json()).toMatchObject({
    state: 'registered',
    ref: { kind: 'session', target: { sessionId: start.mock.calls[0]![0] } },
  });
  expect(await (await send('read', 'attempt', 'different')).json()).toBeNull();
  expect(await (await send('admit', { ...session, brief: 'Changed' })).json()).toMatchObject({ reason: 'conflict' });
});
it('never substitutes an independent start for an unsupported child or an unmounted workflow', async () => {
  const { send, start } = await fixture();
  expect((await send('admit', workflow)).status).toBe(409);
  expect(
    await (
      await send('admit', {
        kind: 'child',
        attemptId: 'attempt',
        placement: { mode: 'auto' },
        workspaceId: 'w',
        delegationId: 'del',
        parentGeneration: 1,
        prompt: 'Task',
      })
    ).json(),
  ).toMatchObject({ reason: 'incompatible' });
  expect(start).not.toHaveBeenCalled();
});
it('refuses revocation during approval and does not persist a session', async () => {
  const { send, start, consent, spend } = await fixture();
  spend.mockImplementationOnce(async () => {
    consent.mockResolvedValue(false);
    return true;
  });
  expect(await (await send('admit', session)).json()).toMatchObject({ reason: 'denied' });
  expect(start).not.toHaveBeenCalled();
});
it('probes the mounted revision, scopes native attempts and fences workflow observation and control', async () => {
  const { send, commit, control, consent } = await fixture(true);
  const { attemptId, ...probe } = workflow;
  expect(await (await send('probe', probe)).json()).toEqual([host]);
  expect(await (await send('probe', { ...probe, revision: 'stale' })).json()).toEqual([]);
  expect(await (await send('admit', workflow)).json()).toMatchObject({
    state: 'registered',
    attemptId,
    ref: { kind: 'workflow', run: { runId: 'run' } },
  });
  expect(commit.mock.calls[0]![0].attemptId).not.toBe(attemptId);
  expect(await (await send('observe', { attemptId })).json()).toEqual({ events: ['event'] });
  const command = { attemptId, controlId: 'stop', generation: 2, action: 'cancel' };
  expect((await send('control', { ...command, generation: 1 })).status).toBe(403);
  expect((await send('control', command)).status).toBe(200);
  expect((await send('control', command)).status).toBe(200);
  expect(control).toHaveBeenCalledTimes(1);
  consent.mockResolvedValue(false);
  expect((await send('observe', { attemptId })).status).toBe(403);
});

it('rejects unsigned owner decisions, local-only placement, mismatched revisions and extra request fields', async () => {
  const { send, approvals, start, commit, spend } = await fixture(true);
  approvals.checkHookGrants = async () => [false];
  expect(await (await send('admit', session)).json()).toMatchObject({ reason: 'denied' });
  expect(await (await send('admit', { ...workflow, attemptId: 'two', revision: 'stale' })).json()).toMatchObject({
    reason: 'incompatible',
  });
  expect(await (await send('admit', { ...session, placement: { mode: 'local' } })).json()).toMatchObject({
    reason: 'invalid',
  });
  expect(await (await send('admit', { ...session, environment: { TOKEN: 'secret' } })).json()).toMatchObject({
    reason: 'invalid',
  });
  expect((await send('probe', workflow)).status).toBe(400);
  expect((await send('admit', session, 'invalid source')).status).toBe(400);
  expect(start).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(spend).not.toHaveBeenCalled();
});

it('recovers a committed workflow after the original transport loses its reply', async () => {
  const { send, commit, recover } = await fixture(true);
  commit.mockRejectedValueOnce(new Error('secret-canary'));
  expect(await (await send('admit', workflow)).json()).toEqual({ state: 'pending', attemptId: 'attempt' });
  const id = commit.mock.calls[0]![0].attemptId;
  const run = { runId: 'run', runKey: 'key', ownerSessionId: 'owner', registryWorkspace: 'w' };
  recover.mockResolvedValueOnce({
    attemptId: id,
    state: 'registered',
    generation: 3,
    ref: { kind: 'workflow', target: { ...host, workspaceId: 'w', sessionId: 'owner' }, run },
  });
  const receipt = await (await send('read', 'attempt')).json();
  expect(receipt).toMatchObject({ state: 'registered', generation: 3, attemptId: 'attempt', ref: { run } });
  expect(await (await send('admit', workflow)).json()).toEqual(receipt);
  expect(recover).toHaveBeenCalledWith(id);
  expect(commit).toHaveBeenCalledTimes(1);
});

it('requires the exact non-redelegable C5 operation, package, source session and generation', () => {
  const g = context('admit').grant.payload;
  const body = { sessionId: 'source', parentGeneration: 1, input: session };
  expect(cloudExecutionGrant(g, 'execution.admit', body)).toBe(true);
  expect(cloudExecutionGrant(g, 'execution.read', body)).toBe(false);
  const patches: (typeof g.constraints)[] = [
    { package: 'elsewhere' },
    { sessionId: 'other' },
    { parentGeneration: 2 },
    { extra: true },
  ];
  for (const patch of patches) {
    expect(cloudExecutionGrant({ ...g, constraints: { ...g.constraints, ...patch } }, 'execution.admit', body)).toBe(
      false,
    );
  }
  expect(cloudExecutionGrant({ ...g, operations: ['execution.admit', 'chat.post'] }, 'execution.admit', body)).toBe(
    false,
  );
});

it('rechecks authority after spending approval before committing a mounted launch', async () => {
  const { spend, consent, send, commit } = await fixture(true);
  spend.mockImplementationOnce(async () => {
    consent.mockResolvedValue(false);
    return true;
  });
  await send('admit', workflow);
  expect(spend).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
});

it('atomically copies only the coordinator starter, scopes reads, and enforces the Cloud quota', () => {
  const { storage, database } = fileFixture((db) =>
    db.exec(
      "CREATE TABLE cloud_sessions(id TEXT PRIMARY KEY, workspace TEXT,name TEXT,created TEXT); CREATE TABLE cloud_session_starters(session TEXT PRIMARY KEY, starter TEXT); CREATE TABLE cloud_coordinator_roles(session TEXT,workspace TEXT); INSERT INTO cloud_coordinator_roles VALUES ('coordinator','w'); INSERT INTO cloud_session_starters VALUES ('coordinator','owner');",
    ),
  );
  try {
    const doStorage = {
      ...storage,
      sql: {
        exec(query: string, ...args: (string | number | ArrayBuffer | null)[]) {
          const result = storage.sql.exec(query, ...args);
          return { ...result, one: () => result.toArray()[0] };
        },
      },
    } as unknown as Parameters<typeof cloudExecutionStart>[0];
    const c = context('admit');
    cloudExecutionStart(doStorage, c, 'remote-one', 'Review', 1);
    expect(cloudExecutionRecorded(doStorage, c, 'remote-one')).toBe(true);
    expect(cloudExecutionRecorded(doStorage, { ...c, workspaceId: 'other' }, 'remote-one')).toBe(false);
    expect(database.prepare("SELECT starter FROM cloud_session_starters WHERE session='remote-one'").get()).toEqual({
      starter: 'owner',
    });
    expect(() => cloudExecutionStart(doStorage, c, 'remote-two', 'Review', 1)).toThrow('limit');
    expect(cloudExecutionRecorded(doStorage, c, 'remote-two')).toBe(false);
  } finally {
    database.close();
  }
});

it('routes only delegated POSTs, with signed workspace and exact operation', () => {
  const token = 'e30.' + btoa(JSON.stringify({ org: 'mesh' })) + '.signature';
  const headers = { 'x-po-identity-token': token, 'x-po-federation-grant': JSON.stringify(context('admit').grant) };
  const url = 'https://cloud.example/api/network/workspaces/w/execution/admit';
  const request = new Request(url, { method: 'POST', headers });
  expect(cloudProof(request, cloudRoute(request)!)).toMatchObject({
    org: 'mesh',
    workspaceId: 'w',
    operation: 'execution.admit',
    token,
    grant: context('admit').grant,
  });
  expect(cloudRoute(new Request(url, { headers }))).toBeUndefined();
  expect(cloudRoute(new Request(url + '?as=owner', { method: 'POST', headers }))).toBeUndefined();
  expect(
    cloudRoute(new Request(url, { method: 'POST', headers: { authorization: 'Bearer ' + token } })),
  ).toBeUndefined();
});

it('replays a terminal workflow receipt across coordinator replacement without approving or launching again', async () => {
  const first = await fixture(true);
  const receipt = await (await first.send('admit', workflow)).json();
  expect(receipt).toMatchObject({ state: 'registered' });
  const replacement = await fixture(true, first.db, 'replacement');
  expect(await (await replacement.send('admit', workflow)).json()).toEqual(receipt);
  expect(await (await replacement.send('read', workflow.attemptId)).json()).toEqual(receipt);
  expect(await (await replacement.send('admit', { ...workflow, revision: 'changed' })).json()).toMatchObject({
    reason: 'conflict',
  });
  expect(replacement.approvals.submit).not.toHaveBeenCalled();
  expect(replacement.commit).not.toHaveBeenCalled();
});

it('never repeats an uncertain launch on a fresh coordinator without the original native receipt', async () => {
  const first = await fixture(true);
  first.commit.mockRejectedValueOnce(new Error('lost response'));
  expect(await (await first.send('admit', workflow)).json()).toMatchObject({ state: 'pending' });
  const replacement = await fixture(true, first.db, 'replacement');
  expect(await (await replacement.send('admit', workflow)).json()).toMatchObject({ state: 'pending' });
  expect(replacement.recover).toHaveBeenCalledWith(first.commit.mock.calls[0]![0].attemptId);
  expect(replacement.commit).not.toHaveBeenCalled();
  expect(replacement.approvals.submit).not.toHaveBeenCalled();
});

it('shares the network reservation across racing mounts but isolates workspaces and source generations', async () => {
  const first = await fixture(true);
  const second = await fixture(true, first.db, 'replacement');
  await Promise.all([first.send('admit', workflow), second.send('admit', workflow)]);
  expect(first.commit.mock.calls.length + second.commit.mock.calls.length).toBe(1);
  expect(first.spend.mock.calls.length + second.spend.mock.calls.length).toBe(1);
  const original = context('read');
  const otherGeneration = context('read');
  otherGeneration.grant.payload.constraints.parentGeneration = 2;
  const otherWorkspace = context('read');
  otherWorkspace.workspaceId = otherWorkspace.grant.payload.workspaceId = 'other';
  const renewed = context('read');
  renewed.grant.payload.grantId = 'renewed';
  renewed.caller = { ...caller, via: { ...caller.via, grantId: 'renewed' } };
  for (const c of [original, renewed, otherGeneration, otherWorkspace]) {
    const journal = await cloudExecutionJournal(first.db, c);
    expect(Boolean(await journal?.get(workflow.attemptId))).toBe(c === original || c === renewed);
  }
});

it('returns bounded readiness only for verified live probes; rechecks authorization without admission', async () => {
  const { send, consent, start, commit } = await fixture(true);
  const { attemptId, ...input } = workflow;
  const probe = async (revision: string) => (await send('probe', { ...input, revision }, 'source', true)).json();
  const rows = await probe('rev');
  expect(rows).toMatchObject([
    { target: { ...host, workspaceId: 'w' }, generation: 1, state: 'ready', capabilities: [] },
  ]);
  if (!Array.isArray(rows)) throw new Error('Expected readiness rows');
  expect(rows[0].expiresAt - rows[0].observedAt).toBe(15000);
  expect(await probe('stale')).toMatchObject([{ state: 'incompatible' }]);
  consent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await probe('rev')).toEqual([]);
  expect((await send('admit', { ...input, attemptId }, 'source', true)).status).toBe(403);
  expect(start).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});
