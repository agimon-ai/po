import {
  DURABLE_OBJECT_SQLITE_DB_CAPABILITIES,
  fromSqliteDatabase,
  sanitizePluginDbPrefix,
} from '@agimon-ai/po-contract/db';
import type { PoApprovalService } from '@agimon-ai/po-core/approval';
import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import { DurableObject } from 'cloudflare:workers';

import { cloudExecutionSource } from '../../../src/composition/cloudExecutionSource';
import { DurableObjectDatabase } from '../../../src/composition/durableObjectDatabase';

export class ExecutionSourceProbe extends DurableObject {
  readonly instance = crypto.randomUUID();
  async fetch(request: Request) {
    const action = new URL(request.url).pathname.split('/')[2];
    const database = fromSqliteDatabase(
      new DurableObjectDatabase(this.ctx.storage),
      DURABLE_OBJECT_SQLITE_DB_CAPABILITIES,
    );
    // Age only the durable receipt, not the worker clock or the live grant.
    if (action === 'timeout')
      await database.run(
        'UPDATE ' +
          sanitizePluginDbPrefix('@agimon-ai/po-network') +
          "_controls SET created_at=created_at-60000 WHERE control_id LIKE 'approval/%'",
      );
    const submitted: string[] = [],
      checked: unknown[] = [],
      committed: unknown[] = [],
      operations: string[] = [];
    let enrollmentGeneration = 1;
    const approvals: PoApprovalService = {
      registerExecutor: () => () => {},
      submit: async () => {
        const id = crypto.randomUUID();
        submitted.push(id);
        return { id };
      },
      checkHookGrants: async (keys) => {
        checked.push(...keys);
        if (action === 'stale') enrollmentGeneration++;
        return [action !== 'queue'];
      },
      commitHookGrants: async (keys) => {
        committed.push(...keys);
        return true;
      },
    };
    const host = { networkId: 'mesh', hostId: 'peer' };
    const service = await cloudExecutionSource({
      database,
      sessionId: 'source',
      workspaceId: 'w',
      principal: { issuer: 'issuer', subject: 'owner' },
      callingHost: { networkId: 'mesh', hostId: 'po-cloud' },
      parentGeneration: 1,
      current: () => true,
      enabled: true,
      approvals: () => approvals,
      candidates: async () => [
        {
          host,
          workspaceId: 'w',
          operations: ['execution.probe', 'execution.admit', 'execution.read'],
          grantId: 'grant',
          enrollmentGeneration,
        },
      ],
      dispatch: async (_, op) => {
        operations.push(op);
        return {
          status: 200,
          body:
            op === 'probe'
              ? [host]
              : {
                  attemptId: 'attempt',
                  state: 'registered',
                  generation: 1,
                  ref: { kind: 'session', target: { ...host, workspaceId: 'w', sessionId: 'remote' } },
                },
        };
      },
    });
    const { state } = await service.admit({
      kind: 'session',
      workspaceId: 'w',
      attemptId: 'attempt',
      placement: { mode: 'auto' },
      name: 'Job',
      brief: 'Private',
    });
    return Response.json({ instance: this.instance, state, submitted, checked, committed, operations });
  }
}
export default {
  fetch(request: Request, env: { PROBE: DurableObjectNamespace }) {
    const name = new URL(request.url).pathname.split('/')[1]!;
    return env.PROBE.get(env.PROBE.idFromName(name)).fetch(request.url);
  },
};
