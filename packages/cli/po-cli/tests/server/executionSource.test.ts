import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createExecutionSource } from '@agimon-ai/po-network';
import { federationDigest } from '@agimon-ai/po-web-security/deviceProof';
import { it, expect, vi } from 'vitest';

import { nodeExecutionDispatcher } from '../../src/builders/server/executionDestination';
import { nodeExecutionSource } from '../../src/builders/server/executionSource';
import { testPlacementDatabase } from './testPlacementDatabase';

it('binds the active owner and scoped C5 work, rechecks approval and keeps reads available during rollback', async () => {
  const database = await testPlacementDatabase();
  try {
    const session = { workspaceId: 'w', sessionId: 'source' };
    const owner = { issuer: 'issuer', subject: 'person' };
    const self = { hostId: 'A', owner, enrollmentGeneration: 1 };
    const peer = { hostId: 'B', owner, enrollmentGeneration: 1 };
    const target = { networkId: 'n', hostId: 'B' };
    let live = true;
    let enabled = false;
    let discovery = false;
    let crossPerson = false;
    let coordinator = false;
    const spend = vi.fn(async () => true);
    const approvals = {
      submit: vi.fn(async () => ({ id: 'decision' })),
      registerExecutor: () => () => {},
      checkHookGrants: async () => [true],
      commitHookGrants: spend,
    };
    const source = () =>
      nodeExecutionSource(session, {
        database: database.federation,
        placement: database,
        networkId: 'n',
        membership: { self: () => self, roster: async () => ({ hosts: [self, peer], expiresAt: Date.now() + 10000 }) },
        discoveryEnabled: () => discovery,
        coordinator: () => coordinator,
        current: () => live,
        enabled: (cross) => (cross ? crossPerson : enabled),
        approvals: () => approvals,
      });
    const grant = {
      ...owner,
      grantId: 'g',
      deviceKeyId: 'device',
      networkId: 'n',
      callingHostId: 'A',
      targetHostId: 'B',
      workspaceId: 'w',
      redelegable: false,
      notBefore: 0,
      expiresAt: Date.now() + 60000,
      operations: ['execution.probe', 'execution.admit', 'execution.read'],
      constraints: { package: '@agimon-ai/po-network', sessionId: 'other', parentGeneration: 2 },
    };
    const save = () =>
      database.raw.run(
        `INSERT OR REPLACE INTO ${database.federation.prefix}_work(work_id,grant_json,paused) VALUES (?, ?, 0)`,
        'work',
        JSON.stringify({ payload: grant }),
      );
    await save();
    expect(await source()).toBeUndefined();
    grant.constraints.sessionId = session.sessionId;
    await save();
    const policy = await source();
    const dispatch = vi.fn(async ({ operation }: { operation: string }) => {
      if (operation === 'probe') return Response.json([target]);
      if (operation === 'admit') throw new Error('disconnected');
      return Response.json({
        attemptId: 'id',
        state: 'registered',
        generation: 1,
        ref: { kind: 'session', target: { ...target, workspaceId: 'w', sessionId: 's' } },
      });
    });
    const { execution, journal } = await createExecutionSource(session, policy!, dispatch);
    const input = {
      attemptId: 'id',
      kind: 'session',
      name: 'private',
      brief: 'secret',
      workspaceId: 'w',
      placement: { mode: 'auto' },
    } as const;
    expect(await execution.admit(input)).toMatchObject({ state: 'rejected' });
    coordinator = true;
    enabled = true;
    expect(await policy!.visibleGeneration!(target)).toBeUndefined();
    discovery = true;
    expect(await policy!.visibleGeneration!(target)).toBe(1);
    peer.owner = { ...owner, subject: 'someone' };
    expect(await execution.admit(input)).toMatchObject({ state: 'rejected' });
    expect(dispatch).not.toHaveBeenCalled();
    crossPerson = true;
    expect(await policy!.visibleGeneration!(target)).toBeUndefined();
    peer.owner = owner;
    peer.enrollmentGeneration++;
    expect(await execution.admit(input)).toMatchObject({ state: 'rejected' });
    expect(dispatch).not.toHaveBeenCalled();
    peer.enrollmentGeneration--;
    coordinator = false;
    expect(await execution.admit(input)).toMatchObject({ reason: 'denied' });
    coordinator = true;
    await database.raw.run(
      `INSERT INTO ${database.federation.prefix}_work(work_id,grant_json,paused) SELECT 'duplicate',grant_json,paused FROM ${database.federation.prefix}_work`,
    );
    expect(await execution.admit(input)).toMatchObject({ state: 'rejected' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(approvals.submit).not.toHaveBeenCalled();
    expect(spend).not.toHaveBeenCalled();
    expect(await journal.get(input.attemptId)).toBeUndefined();
    await database.raw.run(`DELETE FROM ${database.federation.prefix}_work WHERE work_id='duplicate'`);
    spend.mockImplementationOnce(async () => {
      live = false;
      return true;
    });
    expect(await execution.admit(input)).toMatchObject({ state: 'rejected' });
    expect(JSON.stringify(dispatch.mock.calls)).not.toContain('secret');
    live = true;
    expect(await execution.admit(input)).toMatchObject({ state: 'pending' });
    enabled = false;
    expect(await execution.admit(input)).toMatchObject({ state: 'registered' });
    expect(dispatch.mock.calls.map(([r]) => r.operation)).toEqual(['probe', 'probe', 'admit', 'read']);
    expect(spend).toHaveBeenCalledTimes(2);
    await database.raw.run(`UPDATE ${database.federation.prefix}_work SET paused=1`);
    expect(await execution.read('id')).toBeUndefined();
  } finally {
    await database.close();
  }
});

it('requires exact cross-person C5, then independent source and destination human grants before session launch', async () => {
  const database = await testPlacementDatabase();
  try {
    const session = { workspaceId: 'w', sessionId: 'parent' };
    const owner = { issuer: 'issuer', subject: 'alice' };
    const self = { hostId: 'A', owner, enrollmentGeneration: 1 };
    const peer = { hostId: 'B', owner: { ...owner, subject: 'bob' }, enrollmentGeneration: 1 };
    const target = { networkId: 'n', hostId: 'B' };
    const input = {
      kind: 'session',
      name: 'work',
      brief: 'private-canary',
      workspaceId: 'w',
      attemptId: 'one',
      placement: { mode: 'host', target },
    } as const;
    const grant = {
      ...owner,
      grantId: 'g',
      deviceKeyId: 'key',
      networkId: 'n',
      callingHostId: 'A',
      targetHostId: 'B',
      callingEnrollmentGeneration: 1,
      targetEnrollmentGeneration: 1,
      workspaceId: 'w',
      redelegable: false,
      notBefore: 0,
      expiresAt: Date.now() + 60000,
      orgIncarnation: 1,
      orgRoleRevision: 1,
      orgRevocationEpoch: 0,
      operations: ['execution.probe', 'execution.admit', 'execution.read'],
      constraints: {
        package: '@agimon-ai/po-network',
        sessionId: 'parent',
        parentGeneration: 3,
        attemptId: 'one',
        providerSubject: 'bob',
        actionDigest: federationDigest(JSON.stringify(input), nodeWebSecurityCrypto),
      },
    };
    const events: string[] = [];
    function gate(who: string) {
      return {
        submit: vi.fn(async () => ({ id: who })),
        registerExecutor: () => () => {},
        checkHookGrants: async () => [true],
        commitHookGrants: vi.fn(async () => {
          events.push(who);
          return true;
        }),
      };
    }
    const sourceGate = gate('source');
    const destinationGate = gate('destination');
    let enabled = false;
    let registered = false;
    const destination = nodeExecutionDispatcher({
      enabled: (cross) => cross && enabled,
      owner: () => peer.owner,
      database: async () => database,
      capacity: () => true,
      recorded: () => registered,
      signal: new AbortController().signal,
      prompt: async () => {},
      mount: () => ({
        sessionId: 'coordinator',
        approvals: destinationGate,
        current: () => true,
        start: async (_id, _name, check) => {
          check();
          events.push('start');
          registered = true;
        },
      }),
    });
    await database.raw.run(
      `INSERT INTO ${database.federation.prefix}_work(work_id,grant_json,paused) VALUES (?, ?, 0)`,
      'work',
      JSON.stringify({ payload: grant }),
    );
    const policy = await nodeExecutionSource(session, {
      database: database.federation,
      placement: database,
      networkId: 'n',
      membership: { self: () => self, roster: async () => ({ hosts: [self, peer], expiresAt: Date.now() + 10000 }) },
      discoveryEnabled: () => true,
      coordinator: () => true,
      current: () => true,
      enabled: (cross) => cross && enabled,
      approvals: () => sourceGate,
    });
    const { execution } = await createExecutionSource(session, policy!, async ({ operation, body }) => {
      events.push(operation);
      return destination(
        new Request('https://home/api/network/workspaces/w/execution/' + operation, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
        { principal: owner, org: 'n', device: { keyId: 'key' }, via: { callingHostId: 'A', grantId: 'g' } },
        target,
        'w',
        async () => true,
      );
    });
    expect(await execution.admit(input)).toMatchObject({ state: 'rejected' });
    enabled = true;
    expect(await execution.admit({ ...input, placement: { mode: 'auto' } })).toMatchObject({ state: 'rejected' });
    expect(events).toEqual([]);
    expect(await execution.admit({ ...input, brief: 'changed' })).toMatchObject({ state: 'rejected' });
    expect(sourceGate.submit).not.toHaveBeenCalled();
    sourceGate.commitHookGrants.mockResolvedValueOnce(false);
    expect(await execution.admit(input)).toMatchObject({ state: 'rejected' });
    expect(events).toEqual(['probe', 'probe']);
    expect(await execution.admit(input)).toMatchObject({ state: 'registered' });
    expect(events).toEqual(['probe', 'probe', 'probe', 'source', 'admit', 'destination', 'start']);
    for (const approvals of [sourceGate, destinationGate]) {
      const records = JSON.stringify(approvals.submit.mock.calls);
      expect(records).not.toContain(input.brief);
      expect(records).toContain('crossPerson');
    }
    enabled = false;
    expect(await execution.read('one')).toMatchObject({ state: 'registered' });
    expect(destinationGate.commitHookGrants).toHaveBeenCalledTimes(1);
  } finally {
    await database.close();
  }
});

it('recovers only the exact unexpired source approval after reopening SQLite and fences withdrawn work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'execution-source-'));
  const file = join(dir, 'source.sqlite');
  const open = () => testPlacementDatabase(file);
  let database = await open();
  const session = { sessionId: 'source', workspaceId: 'w' };
  const owner = { issuer: 'issuer', subject: 'owner' };
  const self = { owner, hostId: 'local', enrollmentGeneration: 1 };
  const peer = { owner, hostId: 'remote', enrollmentGeneration: 1 };
  const target = { networkId: 'mesh', hostId: peer.hostId };
  const input = {
    kind: 'session',
    attemptId: 'retry',
    workspaceId: 'w',
    name: 'Job',
    brief: 'receipt-canary',
    placement: { mode: 'host', target },
  } as const;
  const now = Date.now();
  const grant = {
    ...owner,
    grantId: 'grant',
    deviceKeyId: 'key',
    networkId: 'mesh',
    callingHostId: 'local',
    targetHostId: 'remote',
    workspaceId: 'w',
    redelegable: false,
    notBefore: now - 100,
    expiresAt: now + 600_000,
    operations: ['execution.probe', 'execution.admit', 'execution.read'],
    constraints: { package: '@agimon-ai/po-network', sessionId: 'source', parentGeneration: 4 },
  };
  let connected = false;
  const approvals = {
    submit: vi.fn(async () => ({ id: crypto.randomUUID() })),
    registerExecutor: () => () => {},
    checkHookGrants: vi.fn(async () => [connected]),
    commitHookGrants: vi.fn(async () => true),
  };
  const dispatch = vi.fn(async ({ operation }: { operation: string }) => {
    if (operation === 'probe') return Response.json([target]);
    if (operation === 'admit') throw new Error('reply lost');
    return Response.json({
      attemptId: 'retry',
      state: 'registered',
      generation: 1,
      ref: { kind: 'session', target: { ...target, workspaceId: 'w', sessionId: 'job' } },
    });
  });
  async function mount() {
    const policy = await nodeExecutionSource(session, {
      database: database.federation,
      placement: database,
      networkId: 'mesh',
      membership: { self: () => self, roster: async () => ({ hosts: [self, peer], expiresAt: now + 600_000 }) },
      coordinator: () => true,
      discoveryEnabled: () => false,
      current: () => true,
      enabled: () => true,
      approvals: () => approvals,
    });
    return (await createExecutionSource(session, policy!, dispatch)).execution;
  }
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  try {
    await database.raw.run(
      `INSERT INTO ${database.federation.prefix}_work(work_id,grant_json,paused) VALUES (?, ?, 0)`,
      'work',
      JSON.stringify({ payload: grant }),
    );
    const first = await mount();
    const expired = { ...input, attemptId: 'expired' };
    expect(await first.admit(expired)).toMatchObject({ state: 'rejected' });
    vi.setSystemTime(now + 10_000);
    expect(await first.admit(input)).toMatchObject({ state: 'rejected' });
    expect(approvals.commitHookGrants).not.toHaveBeenCalled();
    expect(JSON.stringify(await database.raw.all(`SELECT * FROM ${database.prefix}_controls`))).not.toContain(
      input.brief,
    );
    await database.close();
    database = await open();
    const resumed = await mount();
    connected = true;
    vi.setSystemTime(now + 60_000);
    expect(await resumed.admit(expired)).toMatchObject({ state: 'rejected' });
    await database.raw.run(`UPDATE ${database.federation.prefix}_work SET paused=1`);
    expect(await resumed.admit(input)).toMatchObject({ state: 'rejected' });
    expect(approvals.commitHookGrants).not.toHaveBeenCalled();
    await database.raw.run(`UPDATE ${database.federation.prefix}_work SET paused=0`);
    expect(await resumed.admit(input)).toMatchObject({ state: 'pending' });
    expect(await (await mount()).admit(input)).toMatchObject({ state: 'registered' });
    expect(approvals.submit).toHaveBeenCalledTimes(2);
    expect(approvals.checkHookGrants.mock.calls[2]).toEqual(approvals.checkHookGrants.mock.calls[1]);
    expect(approvals.commitHookGrants).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ approvalId: (await approvals.submit.mock.results[1]!.value).id })],
      { requireInteractiveOwner: true },
    );
    expect(dispatch.mock.calls.filter(([r]) => r.operation === 'admit')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
