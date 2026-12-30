import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ExecutionAdmission, ExecutionReceipt } from '@agimon-ai/po-core/sharedModels';
import { afterEach, expect, it, vi } from 'vitest';

import {
  createExecutionDestination,
  createRemoteExecutionService,
  placementDigest,
  createPlacementJournal,
  type PlacementPorts,
  type DestinationPorts,
} from '../src/services/placement';
import { replayDatabase } from './replayDatabase';

const host = { networkId: 'mesh', hostId: 'B' };
const request = {
  kind: 'session',
  attemptId: 'one',
  workspaceId: 'w',
  name: 'Independent',
  brief: 'Review',
  placement: { mode: 'auto' },
} satisfies ExecutionAdmission;
const target = { ...host, workspaceId: 'w', sessionId: 'registered' };
const registered: ExecutionReceipt = {
  attemptId: 'one',
  state: 'registered',
  generation: 3,
  ref: { kind: 'session', target },
};
const eligible = {
  authenticated: true,
  enrolled: true,
  member: true,
  workspace: true,
  providerConsent: true,
  operation: true,
  compatible: true,
  capacity: true,
  approved: true,
};
const databases: Awaited<ReturnType<typeof replayDatabase>>[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});
async function fixture() {
  const db = await replayDatabase();
  databases.push(db);
  const commit = vi.fn(async () => registered);
  const gate = vi.fn(async () => eligible);
  const runtime = { control: vi.fn(async () => {}), observe: vi.fn(async () => ({ events: ['ready'] })) };
  const destination: DestinationPorts = {
    host,
    journal: await createPlacementJournal(db, 'destination'),
    authority: 'caller',
    authorize: async () => true,
    gate,
    commit,
    recover: async () => undefined,
    runtime,
  };
  const source: PlacementPorts = {
    journal: await createPlacementJournal(db, 'source'),
    authority: 'caller',
    authorize: async () => true,
    candidates: async () => [host],
    destination: () => createExecutionDestination(destination),
  };
  return { db, source, destination, commit, gate, runtime, service: createRemoteExecutionService(source) };
}
it('reserves once across competing deliveries and rejects changed inputs or authority', async () => {
  const { service, source, commit, destination } = await fixture();
  await Promise.all([service.admit(request), service.admit(request)]);
  expect(await service.read('one')).toEqual(registered);
  expect(await createExecutionDestination(destination).admit(request)).toEqual(registered);
  expect(await service.admit({ ...request, brief: 'changed' })).toMatchObject({ reason: 'conflict' });
  expect(await createRemoteExecutionService({ ...source, authority: 'different' }).admit(request)).toMatchObject({
    reason: 'conflict',
  });
  expect(commit).toHaveBeenCalledTimes(1);
});
it('recovers authoritative identity after commit loss without retargeting or relaunch', async () => {
  const { source, service, commit, destination } = await fixture();
  commit.mockRejectedValueOnce(new Error('secret-canary'));
  expect(await service.admit(request)).toEqual({ attemptId: 'one', state: 'pending' });
  source.candidates = async () => [{ ...host, hostId: 'C' }];
  source.destination = (address) => {
    expect(address).toEqual(host);
    return createExecutionDestination(destination);
  };
  const restarted = createRemoteExecutionService(source);
  expect(await restarted.admit(request)).toEqual({ attemptId: 'one', state: 'pending' });
  destination.recover = async () => registered;
  expect(await restarted.read('one')).toEqual(registered);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await source.journal.get('one'))).not.toContain(request.brief);
});
it.each(Object.keys(eligible))('rechecks %s immediately before commit and persists rejection', async (key) => {
  const { gate, service, commit } = await fixture();
  gate.mockResolvedValueOnce(eligible).mockResolvedValueOnce({ ...eligible, [key]: false });
  const receipt = await service.admit(request);
  expect(receipt.state).toBe('rejected');
  expect(await service.admit(request)).toEqual(receipt);
  expect(commit).not.toHaveBeenCalled();
});
it('requires genuine child support', async () => {
  const { service, commit } = await fixture();
  expect(
    await service.admit({
      kind: 'child',
      attemptId: 'one',
      workspaceId: 'w',
      placement: request.placement,
      prompt: 'task',
      delegationId: 'd',
      parentGeneration: 2,
    }),
  ).toMatchObject({ reason: 'incompatible' });
  expect(commit).not.toHaveBeenCalled();
});
it('refuses extra credentials, local requests and long briefs before discovery', async () => {
  const { source, service } = await fixture();
  const candidates = vi.spyOn(source, 'candidates');
  for (const input of [
    { ...request, env: { TOKEN: 'secret' } },
    { ...request, brief: 'a'.repeat(4001) },
    { ...request, placement: { mode: 'local' as const } },
  ])
    expect(await service.admit(input)).toMatchObject({ reason: 'invalid' });
  expect(candidates).not.toHaveBeenCalled();
});
it('applies one source quota even across different hosts', async () => {
  const { source, service } = await fixture();
  for (let i = 0; i < 6; i++) {
    const address = { ...host, hostId: String(i) };
    source.candidates = async () => [address];
    const receipt = await service.admit({
      ...request,
      attemptId: String(i),
      placement: { mode: 'host', target: address },
    });
    expect(receipt).toMatchObject({ reason: i === 5 ? 'quota' : 'incompatible' });
  }
});
it('separates observation from authorization to control and fences generation', async () => {
  const { service, runtime, destination } = await fixture();
  await service.admit(request);
  expect(await service.observe({ attemptId: 'one', cursor: 'last' })).toEqual({ events: ['ready'] });
  const input = { attemptId: 'one', controlId: 'control', action: 'cancel' as const, generation: 3 };
  await expect(service.control({ ...input, generation: 2 })).rejects.toThrow('unavailable');
  destination.authorize = async (operation) => operation !== 'control';
  await expect(service.control(input)).rejects.toThrow('unavailable');
  destination.authorize = async () => true;
  await service.control(input);
  expect(runtime.control).toHaveBeenCalledTimes(1);
});
it('shares migrated placement records across connections without changing unrelated tables', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-upgrade-'));
  const file = path.join(dir, 'placement.db');
  const open = () => replayDatabase(file);
  const old = await open();
  try {
    await old.raw.exec('CREATE TABLE prior_state (revision INTEGER NOT NULL)');
    await old.raw.exec('INSERT INTO prior_state VALUES (7)');
    const journal = await createPlacementJournal(old, 'caller');
    const digest = await placementDigest('caller', request);
    await journal.recordApproval('one', digest, 'receipt');
    const next = await open();
    try {
      const [a, b] = await Promise.all([createPlacementJournal(old, 'caller'), createPlacementJournal(next, 'caller')]);
      for (const reader of [a, b]) expect(await reader.approvalId('one', digest)).toBe('receipt');
      expect(
        await next.raw.get(
          `SELECT name FROM sqlite_master WHERE type='index' AND name='${next.prefix}_placement_quota'`,
        ),
      ).toEqual({
        name: `${next.prefix}_placement_quota`,
      });
      expect(await old.raw.get('SELECT revision FROM prior_state')).toEqual({ revision: 7 });
    } finally {
      await next.close();
    }
  } finally {
    await old.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('fences child cancellation and cursor advancement across database reopen without retaining prompts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-'));
  const file = path.join(dir, 'placement.db');
  const open = () => replayDatabase(file);
  const { source, destination } = await fixture();
  const db = await open();
  try {
    const approvals = await createPlacementJournal(db, 'caller');
    const digest = await placementDigest('caller', request);
    expect(await approvals.recordApproval('one', digest, 'receipt')).toBe('receipt');
    expect(await approvals.recordApproval('one', digest, 'other')).toBe('receipt');
    expect(JSON.stringify(await db.raw.all(`SELECT * FROM ${db.prefix}_controls`))).not.toContain(request.brief);
    source.journal = await createPlacementJournal(db, 'caller');
    destination.gate = async () => ({
      ...eligible,
      child: {
        durableParent: true,
        delegation: true,
        restrictions: true,
        sharing: true,
        cancellation: true,
        reconciliation: true,
      },
    });
    destination.commit = async () => ({ ...registered, ref: { kind: 'child', target } });
    expect(
      await createRemoteExecutionService(source).admit({
        kind: 'child',
        attemptId: 'one',
        workspaceId: 'w',
        placement: request.placement,
        prompt: 'prompt-canary',
        delegationId: 'd',
        parentGeneration: 7,
      }),
    ).toMatchObject({ state: 'registered' });
    expect(JSON.stringify(await db.raw.all(`SELECT * FROM ${db.prefix}_intents`))).not.toContain('prompt-canary');
  } finally {
    await db.close();
  }
  const reopened = await open();
  try {
    const journal = await createPlacementJournal(reopened, 'caller');
    expect((await journal.get('one'))?.receipt).toMatchObject({ ref: { kind: 'child', target } });
    const digest = await placementDigest('caller', request);
    expect(await journal.approvalId('one', digest)).toBe('receipt');
    expect(await journal.approvalId('two', digest)).toBeUndefined();
    expect(
      await journal.approvalId('one', await placementDigest('caller', { ...request, brief: 'changed' })),
    ).toBeUndefined();
    expect(await (await createPlacementJournal(reopened, 'other')).approvalId('one', digest)).toBeUndefined();
    expect(await journal.cancelChild('one', 6)).toBe(false);
    expect(await journal.cancelChild('one', 7)).toBe(true);
    expect(await journal.cancelChild('one', 7)).toBe(true);
    expect(await journal.advanceCursor('one', undefined, 'first')).toBe(true);
    expect(await journal.advanceCursor('one', undefined, 'stale')).toBe(false);
    expect(await journal.child('one')).toEqual({
      delegationId: 'd',
      parentGeneration: 7,
      cancelled: true,
      cursor: 'first',
    });
    expect(await (await createPlacementJournal(reopened, 'other')).get('one')).toBeUndefined();
  } finally {
    await reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
it('deduplicates control IDs across remounts and rejects changed or interrupted commands', async () => {
  const { db, service, destination, runtime } = await fixture();
  await service.admit(request);
  const control = {
    attemptId: 'one',
    controlId: 'c',
    generation: 3,
    action: 'steer' as const,
    message: 'control-canary',
  };
  await service.control(control);
  destination.journal = await createPlacementJournal(db, 'destination');
  await service.control(control);
  await expect(service.control({ ...control, message: 'changed' })).rejects.toThrow('unavailable');
  expect(runtime.control).toHaveBeenCalledTimes(1);
  runtime.control.mockRejectedValueOnce(new Error('secret-canary'));
  for (let i = 0; i < 2; i++)
    await expect(service.control({ ...control, controlId: 'uncertain' })).rejects.toThrow('Execution unavailable');
  expect(runtime.control).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(await db.raw.all(`SELECT * FROM ${db.prefix}_controls`))).not.toContain('canary');
});
it('retains complete workflow registration on lost reply without launching again', async () => {
  const { db, source, destination } = await fixture();
  const run = { runId: 'r', ownerSessionId: target.sessionId, runKey: 'key', registryWorkspace: 'w' };
  const receipt: ExecutionReceipt = {
    attemptId: 'one',
    state: 'registered',
    generation: 3,
    ref: { kind: 'workflow', target, run },
  };
  destination.commit = vi.fn(async () => receipt);
  const remote = createExecutionDestination(destination);
  source.destination = () => ({
    ...remote,
    async admit(input) {
      await remote.admit(input);
      throw new Error('reply lost');
    },
  });
  const input = {
    kind: 'workflow' as const,
    definition: { source: 'workspace', key: 'example' },
    revision: 'v1',
    attemptId: 'one',
    placement: request.placement,
    workspaceId: 'w',
  };
  expect(await createRemoteExecutionService(source).admit(input)).toEqual({ state: 'pending', attemptId: 'one' });
  expect(await db.raw.get(`SELECT status FROM ${db.prefix}_intents WHERE scope='source'`)).toEqual({
    status: 'uncertain',
  });
  source.journal = await createPlacementJournal(db, 'source');
  expect(await createRemoteExecutionService(source).admit(input)).toEqual(receipt);
  expect(destination.commit).toHaveBeenCalledTimes(1);
});
it('fails closed on unexpected output and on unauthorized content before relay', async () => {
  const { service, source, destination, commit } = await fixture();
  source.authorize = async (operation, input, control) =>
    operation === 'control'
      ? control?.action !== 'steer'
      : typeof input === 'string' || input.kind !== 'session' || !input.brief.includes('canary');
  expect(await service.admit({ ...request, brief: 'canary' })).toMatchObject({ reason: 'denied' });
  expect(commit).not.toHaveBeenCalled();
  await service.admit(request);
  destination.runtime.observe = async () => ({ events: [], env: 'canary' });
  await expect(service.observe({ attemptId: 'one' })).rejects.toThrow('Execution unavailable');
  await expect(
    service.control({ attemptId: 'one', controlId: 'c', generation: 3, action: 'steer', message: 'canary' }),
  ).rejects.toThrow('Execution unavailable');
  expect(destination.runtime.control).not.toHaveBeenCalled();
});

it('claims one source prompt and preserves its original timestamp when saving the first receipt', async () => {
  const db = await replayDatabase();
  try {
    const digest = await placementDigest('owner', request);
    const first = await createPlacementJournal(db, 'caller', () => 1000);
    const reopened = await createPlacementJournal(db, 'caller', () => 40000);
    expect(await first.beginApproval('one', digest)).toBe(true);
    expect(await reopened.beginApproval('one', digest)).toBe(false);
    expect(await reopened.approvalId('one', digest)).toBeUndefined();
    expect(await reopened.recordApproval('one', digest, 'queued')).toBe('queued');
    expect(await reopened.recordApproval('one', digest, 'duplicate')).toBe('queued');
    expect(await reopened.approvalReceipt('one', digest)).toEqual({ approvalId: 'queued', createdAt: 1000 });
    const changed = await placementDigest('owner', { ...request, brief: 'changed' });
    expect(await reopened.beginApproval('one', changed)).toBe(true);
    expect(await reopened.approvalId('one', changed)).toBeUndefined();
  } finally {
    await db.close();
  }
});

it('commits one competing reservation and leaves no journal entry for a quota denial', async () => {
  const db = await replayDatabase();
  databases.push(db);
  const journal = await createPlacementJournal(db, 'source', () => 42);
  const limit = { starts: 1, windowMs: 100 };
  const reserve = (attemptId: string) =>
    journal.reserve(
      { digest: 'd', target: host, workspaceId: 'w', kind: 'session', receipt: { state: 'pending', attemptId } },
      limit,
    );
  const results = await Promise.all([reserve('one'), reserve('two')]);
  expect(results.filter((result) => result === 'quota')).toHaveLength(1);
  const [winner, loser] = results[0] === 'quota' ? ['two', 'one'] : ['one', 'two'];
  expect(await journal.get(loser)).toBeUndefined();
  expect(await reserve(winner)).toMatchObject({ created: false });
});

it('fences mirror lanes by pending control, digest and recent start count', async () => {
  const db = await replayDatabase();
  databases.push(db);
  let now = 100;
  const lane = await createPlacementJournal(db, 'lane', () => now);
  expect(await lane.laneAvailable(1, 10)).toBe(true);
  expect(await lane.reserveLane('first', 'parent', 1, 10)).toBe(true);
  await lane.completeControl('first', 'other');
  now += 10;
  expect(await lane.reserveLane('second', 'parent', 1, 10)).toBe(false);
  expect(await lane.hasControl('second', 'parent')).toBe(false);
  await lane.completeControl('first', 'parent');
  expect(await lane.reserveLane('second', 'parent', 1, 10)).toBe(true);
  await lane.completeControl('second', 'parent');
  expect(await lane.laneAvailable(1, 10)).toBe(false);
  expect(await lane.reserveLane('third', 'parent', 1, 10)).toBe(false);
});
