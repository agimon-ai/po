import type { ExecutionProbe, ExecutionReceipt } from '@agimon-ai/po-core/sharedModels';
import { afterEach, expect, it, vi } from 'vitest';

import { childMirrorSessionId, createChildMirrorIssuer } from '../../src/builders/server/childMirror';
import type { ChildParentResolver } from '../../src/builders/server/executionChild';
import { nodeExecutionDispatcher } from '../../src/builders/server/executionDestination';
import { testPlacementDatabase } from './testPlacementDatabase';

const host = { networkId: 'mesh', hostId: 'target' };
const owner = { issuer: 'issuer', subject: 'owner' };
const caller = {
  principal: owner,
  org: 'mesh',
  device: { keyId: 'key' },
  via: { callingHostId: 'source', grantId: 'grant' },
};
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
const databases: Awaited<ReturnType<typeof testPlacementDatabase>>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});
async function fixture(
  mounted = false,
  childParent?: ChildParentResolver,
  enabled?: (crossPerson: boolean) => boolean,
  destinationOwner = owner,
) {
  const db = await testPlacementDatabase();
  databases.push(db);
  const sessions = new Set<string>();
  const start = vi.fn(async (id: string, _name: string, check: () => void) => {
    check();
    sessions.add(id);
  });
  const prompt = vi.fn(async () => {});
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
    sessionId: 'coordinator',
    current: () => true,
    approvals,
    start,
    admissions: mounted ? { destination } : undefined,
  };
  const dispatch = () =>
    nodeExecutionDispatcher({
      childParent,
      discoveryEnabled: () => true,
      enrollmentGeneration: () => 1,
      enabled,
      database: async () => db,
      owner: () => destinationOwner,
      capacity: () => true,
      mount: () => mount,
      recorded: (id) => sessions.has(id),
      prompt,
      signal: new AbortController().signal,
    });
  const send = (op: string, input: unknown, sessionId = 'source', readiness = false, approvalId?: string) =>
    dispatch()(
      new Request('https://host/api/network/workspaces/w/execution/' + op, {
        method: 'POST',
        body: JSON.stringify({
          sessionId,
          parentGeneration: 1,
          input,
          approvalId,
          ...(readiness ? { readiness: true } : {}),
        }),
      }),
      caller,
      host,
      'w',
      consent,
    );
  return { send, start, prompt, consent, spend, commit, recover, control, approvals };
}
it('reserves once across duplicate deliveries and reconciles a lost prompt response without a second session', async () => {
  const { send, start, prompt, spend, approvals } = await fixture();
  prompt.mockRejectedValueOnce(new Error('secret-canary'));
  const responses = await Promise.all([send('admit', session), send('admit', session)]);
  for (const response of responses) expect(await response.text()).not.toContain('secret-canary');
  expect(start).toHaveBeenCalledTimes(1);
  expect(spend).toHaveBeenCalledTimes(1);
  expect(approvals.submit).toHaveBeenCalledTimes(1);
  expect(prompt).toHaveBeenCalledWith(start.mock.calls[0]![0], '/goal -- Check it');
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

const child = {
  kind: 'child',
  workspaceId: 'w',
  attemptId: 'child-one',
  delegationId: 'delegate',
  parentGeneration: 1,
  prompt: 'review',
  placement: { mode: 'auto' },
};
async function childFixture() {
  const revoked = new AbortController();
  const authorize = vi.fn(async () => true);
  const enabled = vi.fn(() => true);
  const stop = vi.fn(async () => {});
  const handle = {
    runId: '',
    state: () => 'running' as const,
    stop,
    subscribe: () => () => {},
    steer: async () => {},
    dispose: async () => {},
  };
  const start = vi.fn(async ({ runId }: { runId: string }) => {
    handle.runId = runId;
    return handle;
  });
  const delegatedRun = vi.fn(
    async (id: string, parent: string): Promise<{ state: 'running' | 'completed'; answer?: string } | undefined> =>
      id === handle.runId && parent === 'source' ? { state: 'running' } : undefined,
  );
  const get = vi.fn(() => (handle.runId ? handle : undefined));
  const restore = vi.fn(async () => handle);
  const abandon = vi.fn(async () => {});
  const binding = {
    caller,
    parent: { networkId: 'mesh', hostId: 'source', workspaceId: 'w', sessionId: 'source' },
    destination: host,
    delegationId: 'delegate',
    parentGeneration: 1,
  };
  const mirror = {
    binding,
    policyRevision: 'rev1',
    service: { harnessSessionId: childMirrorSessionId(binding, 'rev1'), start, delegatedRun, get, restore, abandon },
    authorize,
    revoked: revoked.signal,
    exportAnswer: () => 'filtered',
  };
  const db = await testPlacementDatabase();
  databases.push(db);
  const reopen = () => createChildMirrorIssuer(db, async (id) => (id === 'delegate' ? mirror : undefined));
  const issuer = await reopen();
  expect(await issuer.resolve(binding)).toBeUndefined();
  expect(await issuer.issue('delegate')).toBe(true);
  return {
    ...(await fixture(false, issuer.resolve, enabled)),
    issuer,
    mirror,
    reopen,
    launch: start,
    delegatedRun,
    get,
    stop,
    restore,
    abandon,
    authorize,
    revoked,
    enabled,
  };
}
it('launches only a restricted parent lane and recovers a lost receipt without another launch', async () => {
  const { send, launch, start, spend, delegatedRun, get, restore, authorize } = await childFixture();
  const { attemptId, ...probe } = child;
  expect(await (await send('probe', probe)).json()).toEqual([host]);
  expect(await (await send('probe', { ...probe, parentGeneration: 2 })).json()).toEqual([]);
  expect(await (await send('probe', { ...probe, delegationId: 'other' })).json()).toEqual([]);
  const original = launch.getMockImplementation()!;
  launch.mockImplementationOnce(async (input) => {
    await original(input);
    throw new Error('secret-canary');
  });
  expect(await (await send('admit', child)).json()).toEqual({ attemptId, state: 'pending' });
  const id = launch.mock.calls[0]![0].runId;
  expect(launch.mock.calls[0]![0]).toMatchObject({
    agent: 'remote-child',
    parentSessionId: 'source',
    task: 'review',
    tools: [],
    environment: {},
    source: { kind: 'fresh' },
    capabilityCeiling: { allowedTools: [], allowMcpTools: false, effects: [] },
  });
  get.mockReturnValueOnce(undefined);
  const receipt = await (await send('read', attemptId)).json();
  expect(receipt).toMatchObject({
    attemptId,
    state: 'registered',
    generation: 1,
    ref: { kind: 'child', target: { sessionId: id } },
  });
  expect(restore).toHaveBeenCalledWith(id);
  expect(await (await send('read', attemptId, 'stranger')).json()).toBeNull();
  await Promise.all([send('admit', child), send('admit', child)]);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  expect(spend).toHaveBeenCalledTimes(1);
  delegatedRun.mockResolvedValue({ state: 'completed', answer: 'secret-canary' });
  expect(await (await send('observe', { attemptId })).json()).toEqual({
    cursor: 'completed',
    events: ['completed'],
    snapshot: JSON.stringify({ state: 'completed', answer: 'filtered' }),
  });
  authorize.mockResolvedValue(false);
  expect((await send('observe', { attemptId })).status).toBe(403);
  expect(await (await send('read', attemptId)).json()).toBeNull();
});
it('fences cancellation by parent generation and abandons detached work without restoring it', async () => {
  const { send, get, restore, abandon, stop } = await childFixture();
  const { attemptId } = child;
  await Promise.all([send('admit', child), send('admit', child)]);
  const control = { attemptId, action: 'cancel', generation: 1, controlId: 'cancel' };
  expect((await send('control', { ...control, generation: 0 })).status).toBe(403);
  expect((await send('control', { ...control, action: 'resume' })).status).toBe(403);
  get.mockReturnValue(undefined);
  expect((await send('control', control)).status).toBe(200);
  expect((await send('control', control)).status).toBe(200);
  expect(abandon).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();
});
it('rechecks the delegated parent after approval, honors rollout and stops on revocation', async () => {
  const { send, launch, enabled, revoked, stop, spend, authorize } = await childFixture();
  enabled.mockReturnValue(false);
  const { attemptId, ...probe } = child;
  expect(await (await send('probe', probe)).json()).toEqual([]);
  enabled.mockReturnValue(true);
  spend.mockImplementationOnce(async () => {
    authorize.mockResolvedValue(false);
    return true;
  });
  expect(await (await send('admit', child)).json()).toMatchObject({ reason: 'denied' });
  expect(launch).not.toHaveBeenCalled();
  authorize.mockResolvedValue(true);
  await send('admit', { ...child, attemptId: attemptId + '-next' });
  revoked.abort();
  expect(stop).toHaveBeenCalledTimes(1);
});
it('requires the issued immutable parent, device, grant, host and policy after a restart', async () => {
  const { mirror, reopen } = await childFixture();
  const issuer = await reopen();
  const { binding } = mirror;
  expect(await issuer.resolve(binding)).toBeDefined();
  for (const wrong of [
    { ...binding, parentGeneration: 2 },
    { ...binding, destination: { ...host, hostId: 'elsewhere' } },
    { ...binding, parent: { ...binding.parent, workspaceId: 'elsewhere' } },
    { ...binding, parent: { ...binding.parent, sessionId: 'other' } },
    { ...binding, caller: { ...caller, device: { keyId: 'different' } } },
    { ...binding, caller: { ...caller, principal: { ...owner, issuer: 'other' } } },
    { ...binding, caller: { ...caller, principal: { ...owner, subject: 'other' } } },
    { ...binding, caller: { ...caller, via: { ...caller.via, grantId: 'other' } } },
  ])
    expect(await issuer.resolve(wrong)).toBeUndefined();
  mirror.service.harnessSessionId = 'coordinator';
  expect(await issuer.resolve(binding)).toBeUndefined();
  mirror.policyRevision = 'rev2';
  mirror.service.harnessSessionId = childMirrorSessionId(binding, 'rev2');
  expect(await issuer.issue('delegate')).toBe(false);
  expect(await issuer.resolve(binding)).toBeUndefined();
});
it('persists generation-fenced host revocation and stops a live lane without letting a restart reissue it', async () => {
  const { issuer, send, stop, reopen, mirror } = await childFixture();
  expect(await (await send('admit', child)).json()).toMatchObject({ state: 'registered' });
  expect(await issuer.revoke('delegate', 2)).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(await issuer.revoke('delegate', 1)).toBe(true);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(await (await send('read', child.attemptId)).json()).toBeNull();
  const restarted = await reopen();
  expect(await restarted.issue('delegate')).toBe(false);
  expect(await restarted.resolve(mirror.binding)).toBeUndefined();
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
  expect((await send('admit', { ...input, attemptId }, 'source', true)).status).toBe(400);
  expect(start).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it('does not treat a cross-person session grant as delegation or a destination approval', async () => {
  const resolver = vi.fn(async () => undefined);
  const { send, approvals, start, commit } = await fixture(true, resolver, () => true, { ...owner, subject: 'other' });
  const placement = { mode: 'host', target: host };
  for (const input of [session, { ...child, placement }, { ...workflow, placement }])
    expect((await send('admit', input)).status).toBe(403);
  expect((await send('admit', { ...session, placement }, 'source', false, 'external')).status).toBe(403);
  expect(resolver).not.toHaveBeenCalled();
  expect(approvals.submit).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});
