import { it, expect, vi } from 'vitest';

import { createExecutionSource, type ExecutionSourcePolicy } from '../src/services/placement/source';
import { replayDatabase } from './replayDatabase';

it('requires explicit placement policy and grant, journals child ownership and reconciles without re-sending', async () => {
  const database = await replayDatabase();
  try {
    const host = { hostId: 'B', networkId: 'net' };
    const session = { workspaceId: 'w', sessionId: 'parent' };
    const policy: ExecutionSourcePolicy = {
      database,
      authority: 'issuer/member/A',
      parentGeneration: 3,
      authorize: async () => false,
      candidates: async () => [host],
      workId: async () => undefined,
    };
    const dispatch = vi.fn(async ({ operation }: { operation: string }) => {
      if (operation === 'probe') return Response.json([host]);
      if (operation === 'admit') throw new Error('lost receipt');
      return Response.json({
        state: 'registered',
        generation: 4,
        attemptId: 'one',
        ref: { kind: 'child', target: { ...host, workspaceId: 'w', sessionId: 'child' } },
      });
    });
    const source = await createExecutionSource(session, policy, dispatch);
    const input = {
      kind: 'child',
      workspaceId: 'w',
      placement: { mode: 'host', target: host },
      attemptId: 'one',
      prompt: 'canary',
      delegationId: 'd',
      parentGeneration: 3,
    } as const;
    expect(await source.execution.admit(input)).toMatchObject({ reason: 'denied' });
    policy.authorize = async () => true;
    expect(await source.execution.admit(input)).toMatchObject({ reason: 'incompatible' });
    policy.workId = async () => 'signed';
    expect(await source.execution.admit({ ...input, parentGeneration: 4 })).toMatchObject({ reason: 'denied' });
    expect(await source.execution.admit({ ...input, workspaceId: 'other' })).toMatchObject({ reason: 'denied' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await source.execution.admit(input)).toMatchObject({ state: 'pending' });
    expect(await source.journal.child('one')).toMatchObject({ delegationId: 'd', parentGeneration: 3 });
    const reopened = await createExecutionSource(session, policy, dispatch);
    expect(await reopened.execution.admit(input)).toMatchObject({ state: 'registered' });
    expect(dispatch.mock.calls.map(([req]) => req.operation)).toEqual(['probe', 'admit', 'read']);
    expect(dispatch.mock.calls[1][0]).toMatchObject({
      ...host,
      workId: 'signed',
      body: { sessionId: 'parent', parentGeneration: 3, input },
    });
    expect(JSON.stringify(await database.raw.all(`SELECT * FROM ${database.prefix}_intents`))).not.toContain('canary');
  } finally {
    await database.close();
  }
});

it('probes only the exact workflow identity before dispatch, never extra inputs or an incompatible revision', async () => {
  const database = await replayDatabase();
  try {
    const target = { networkId: 'n', hostId: 'B' };
    const session = { workspaceId: 'w', sessionId: 'p' };
    const probe = {
      kind: 'workflow',
      workspaceId: 'w',
      placement: { mode: 'auto' },
      definition: { source: 'project', key: 'report' },
      revision: 'rev',
      job: 'review',
    } as const;
    const dispatch = vi.fn(async () => Response.json([]));
    const approve = vi.fn(async () => false as const);
    const { execution } = await createExecutionSource(
      session,
      {
        database,
        authority: 'owner',
        parentGeneration: 1,
        authorize: async () => true,
        candidates: async () => [target],
        workId: async () => 'w',
        approve,
      },
      dispatch,
    );
    const bad = { ...probe, attemptId: 'attempt', inputs: { token: 'canary' } };
    expect(await execution.admit(bad)).toMatchObject({ reason: 'invalid' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await execution.admit({ ...probe, attemptId: 'attempt' })).toMatchObject({ reason: 'incompatible' });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      ...target,
      workspaceId: 'w',
      workId: 'w',
      operation: 'probe',
      body: { sessionId: 'p', parentGeneration: 1, input: probe },
    });
    expect(approve).not.toHaveBeenCalled();
  } finally {
    await database.close();
  }
});

it('returns only fresh, exact and still-visible readiness without admission or caller content', async () => {
  const database = await replayDatabase();
  try {
    const target = { networkId: 'n', hostId: 'B' };
    const session = { workspaceId: 'w', sessionId: 'p' };
    const input = {
      kind: 'session',
      name: 'canary',
      brief: 'secret',
      workspaceId: 'w',
      placement: { mode: 'auto' },
    } as const;
    const now = Date.now();
    const row = {
      target: { ...target, workspaceId: 'w' },
      state: 'busy',
      generation: 1,
      observedAt: now,
      expiresAt: now + 10000,
      capabilities: [],
    };
    const dispatch = vi.fn(async () => Response.json([row]));
    const policy: ExecutionSourcePolicy = {
      database,
      authority: 'owner',
      parentGeneration: 1,
      authorize: async () => true,
      candidates: async () => [target],
      workId: async () => 'w',
    };
    const { execution } = await createExecutionSource(session, policy, dispatch);
    expect(await execution.readiness(input)).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
    let generation = 1;
    policy.visibleGeneration = async () => generation;
    expect(await execution.readiness(input)).toEqual([row]);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      ...target,
      workspaceId: 'w',
      workId: 'w',
      operation: 'probe',
      body: {
        sessionId: 'p',
        parentGeneration: 1,
        readiness: true,
        input: { ...input, name: 'probe', brief: 'probe' },
      },
    });
    for (const invalid of [
      { ...row, target: { ...row.target, hostId: 'C' } },
      { ...row, expiresAt: now },
      { ...row, token: 'secret' },
      { ...row, generation: 2 },
    ]) {
      dispatch.mockResolvedValueOnce(Response.json([invalid]));
      expect(await execution.readiness(input)).toEqual([]);
    }
    dispatch.mockImplementationOnce(async () => {
      generation++;
      return Response.json([row]);
    });
    expect(await execution.readiness(input)).toEqual([]);
  } finally {
    await database.close();
  }
});
