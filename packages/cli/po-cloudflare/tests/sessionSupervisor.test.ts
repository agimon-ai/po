import { expect, it, vi } from 'vitest';

import type { RunUpdate } from '../src/composition/runSupervisor';
import { sessionSupervisor, type ExecutionGrant } from '../src/composition/sessionSupervisor';
function setup() {
  const grant: ExecutionGrant = {
    sessionId: 's',
    workspaceId: 'w',
    orgId: 'o',
    incarnation: 1,
    authority: 'host',
    actor: 'a',
    approvedOperation: 'approval',
    workspaceRevision: '1',
    trustClass: 'trusted-session',
    cwd: '/workspace',
    command: 'pwd',
    expiresAt: Date.now() + 30000,
  };
  const put = vi.fn(async (_key: string, _value: string) => ({}));
  const rpc = {
    startRun: vi.fn(async () => ({ runId: 'r', callbackToken: 'secret', leaseGeneration: 1 })),
    updateRun: vi.fn(async (_org: string, _workspace: string, _lease: unknown, patch: RunUpdate) => ({
      runId: 'r',
      leaseGeneration: 1,
      status: 'running' as const,
      cancellation: false,
      heartbeat: 0,
      logOffset: 0,
      owner: grant,
      ...patch,
    })),
  };
  const supervisor = sessionSupervisor({
    bucket: { put } as unknown as R2Bucket,
    sessionId: 's',
    tenant: { org: 'o', workspaceId: 'w' },
    grant: () => grant,
    workspace: () => rpc,
    retain: async () => {},
  });
  return { grant, put, rpc, supervisor };
}
it('limits a smoke grant to the exact shell string before runner allocation', async () => {
  const { grant, rpc, supervisor } = setup();
  grant.command = 'echo hello';
  expect(supervisor.authorizeCommand('echo hello', '/workspace', 'shell')).toBe(true);
  for (const other of ['pwd', 'echo hello ', 'echo hello; pwd', ['echo', 'hello']]) {
    expect(supervisor.authorizeCommand(other, '/workspace', 'shell')).toBe(false);
    await expect(supervisor.begin(other, '/workspace')).rejects.toThrow('Computer execution denied');
  }
  expect(rpc.startRun).not.toHaveBeenCalled();
});
it('denies mismatched operations, directories, stale grants and foreign workspaces before RPC', async () => {
  const { grant, rpc, supervisor } = setup();
  expect(supervisor.authorizeCommand('pwd', '/workspace', 'shell')).toBe(true);
  expect(supervisor.authorizeCommand('pwd', '/other', 'shell')).toBe(false);
  await expect(supervisor.begin('different', '/workspace')).rejects.toThrow();
  grant.workspaceId = 'other';
  await expect(supervisor.begin('pwd', '/workspace')).rejects.toThrow();
  grant.workspaceId = 'w';
  grant.expiresAt = 0;
  await expect(supervisor.begin('pwd', '/workspace')).rejects.toThrow();
  expect(rpc.startRun).not.toHaveBeenCalled();
});
it('persists scoped bounded output before publishing offsets and never includes callback secrets', async () => {
  const { supervisor, put, rpc } = setup();
  const lease = await supervisor.begin('pwd', '/workspace');
  await lease.output('stdout', 'x'.repeat(70000));
  await lease.finish(0);
  const [key, body] = put.mock.calls[1]!;
  expect(key).toBe('v2/orgs/o/workspaces/w/sessions/s/runner-logs/r.json');
  expect(body).not.toContain('secret');
  expect(JSON.parse(body)).toMatchObject({ truncated: true, droppedBytes: 4464, run: { state: 'completed' } });
  expect(rpc.updateRun.mock.calls.at(-1)?.[3]).toEqual({ status: 'succeeded', logOffset: 70000 });
});
it('stops live callbacks on a revision change', async () => {
  const { supervisor, grant, put } = setup();
  const lease = await supervisor.begin('pwd', '/workspace');
  grant.workspaceRevision = '2';
  expect(await lease.heartbeat()).toBe(false);
  await expect(lease.output('stderr', 'test')).rejects.toThrow();
  expect(put).not.toHaveBeenCalled();
});
it('rechecks the initiating socket on alarm wakes and never falls back after revocation', async () => {
  const { supervisor, grant } = setup();
  let active = true;
  const initial = { ...grant };
  grant.revalidate = () => (active ? initial : undefined);
  const lease = await supervisor.begin('pwd', '/workspace');
  grant.actor = 'different-socket';
  expect(await lease.heartbeat()).toBe(true);
  active = false;
  grant.actor = initial.actor;
  expect(await lease.heartbeat()).toBe(false);
  await expect(lease.output('stdout', 'x')).rejects.toThrow('Computer grant expired');
});
