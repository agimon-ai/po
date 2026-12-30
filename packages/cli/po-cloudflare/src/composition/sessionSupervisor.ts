import type { ComputerSupervisor } from './computer';
import type { PoWorkspaceObject } from './poWorkspaceObject';
import { hostedSessionKeys, r2Id } from './r2Keys';
import type { RunOwner, RunUpdate } from './runSupervisor';

export interface ExecutionGrant extends RunOwner {
  /** Recheck the initiating viewer when a heartbeat runs outside socket dispatch. */
  revalidate?: () => ExecutionGrant | undefined;
  workspaceId: string;
  command: string | readonly string[];
  cwd: string;
  expiresAt: number;
}

export function sessionSupervisor(input: {
  sessionId: string;
  tenant: { org: string; workspaceId: string } | undefined;
  bucket: R2Bucket | undefined;
  workspace(org: string, workspace: string): Pick<PoWorkspaceObject, 'startRun' | 'updateRun'>;
  grant(): ExecutionGrant | undefined;
  retain(): Promise<void>;
}): ComputerSupervisor {
  const { tenant, bucket, sessionId } = input;
  function admitted(command: string | readonly string[], cwd: string, grant: ExecutionGrant | undefined) {
    if (
      !bucket ||
      !tenant ||
      !grant ||
      grant.trustClass !== 'trusted-session' ||
      grant.orgId !== tenant.org ||
      grant.workspaceId !== tenant.workspaceId ||
      grant.sessionId !== sessionId ||
      !Number.isSafeInteger(grant.incarnation) ||
      grant.incarnation < 1 ||
      ![grant.authority, grant.actor, grant.workspaceRevision, grant.approvedOperation].every(
        (value) => typeof value === 'string' && value.trim().length > 0,
      ) ||
      !Number.isSafeInteger(grant.expiresAt) ||
      grant.expiresAt <= Date.now() ||
      grant.cwd !== cwd ||
      JSON.stringify(grant.command) !== JSON.stringify(command)
    )
      return;
    const { authority, actor, orgId, incarnation, workspaceRevision, approvedOperation, trustClass } = grant;
    return { authority, actor, orgId, incarnation, workspaceRevision, approvedOperation, trustClass, sessionId };
  }
  return {
    authorizeCommand: (command, cwd) => !!admitted(command, cwd, input.grant()),
    async begin(command, cwd) {
      const grant = input.grant();
      const owner = admitted(command, cwd, grant);
      if (!owner || !tenant || !bucket) throw new Error('Computer execution denied');
      const logs = bucket;
      const { org, workspaceId } = tenant;
      const rpc = input.workspace(org, workspaceId);
      const lease = await rpc.startRun(org, workspaceId, owner);
      const update = (patch: RunUpdate) => rpc.updateRun(org, workspaceId, lease, patch);
      const key = hostedSessionKeys(org, workspaceId, sessionId).logs + r2Id(lease.runId) + '.json';
      const startedAt = new Date().toISOString();
      let output = '',
        offset = 0,
        published = 0;
      const encoder = new TextEncoder();
      const live = () => {
        const current = grant?.revalidate ? grant.revalidate() : input.grant();
        return JSON.stringify(admitted(command, cwd, current)) === JSON.stringify(owner);
      };
      const heartbeat = async () => {
        if (!live()) return false;
        const state = await update({});
        return live() && state.status === 'running' && !state.cancellation;
      };
      async function publish(status?: RunUpdate['status'], code: number | null = null) {
        await input.retain();
        const run = {
          id: lease.runId,
          name: 'Computer',
          command: '[approved operation]',
          cwd,
          pid: 0,
          backend: 'native',
          interactive: false,
          promoted: false,
          startedAt,
          logPath: '',
          state: status ? 'completed' : 'running',
          exit: status
            ? {
                code,
                signal: null,
                reason: status === 'succeeded' ? 'completed' : status === 'cancelled' ? 'stopped' : 'failed',
                finishedAt: new Date().toISOString(),
              }
            : undefined,
        };
        const droppedBytes = offset - encoder.encode(output).length;
        await logs.put(key, JSON.stringify({ run, output, truncated: droppedBytes > 0, droppedBytes }));
        published = offset;
        return update({ logOffset: published, ...(status ? { status } : {}) });
      }
      if (!(await heartbeat())) throw new Error('Computer lease revoked');
      return {
        runId: lease.runId,
        leaseGeneration: lease.leaseGeneration,
        heartbeat,
        async output(_stream, text) {
          if (!live()) throw new Error('Computer grant expired');
          offset += encoder.encode(text).length;
          output = (output + text).slice(-65536);
          if (!published || offset - published >= 65536) {
            const state = await publish();
            if (state.cancellation || state.status !== 'running') throw new Error('Computer lease cancelled');
          }
        },
        async finish(code) {
          if (!(await heartbeat())) throw new Error('Computer lease revoked');
          const status = code === 0 ? 'succeeded' : 'failed';
          if ((await publish(status, code)).status !== status) throw new Error('Computer lease cancelled');
        },
        async fail(cancelled) {
          await publish(cancelled ? 'cancelled' : 'failed');
        },
      };
    },
  };
}
