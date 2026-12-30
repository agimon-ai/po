import type { PoApprovalService } from '@agimon-ai/po-core/approval';
import { sql, desc } from 'drizzle-orm';

import type { EnvironmentStore } from '../environmentStore';
import { queries } from '../environmentStore/queries';

export interface EnvironmentGrantBinding {
  hostId: string;
  workspaceId: string;
  sessionId: string;
  caller: string;
  generation: number;
  targetId: string;
  sourceId: string;
  holderId: string;
  namespace: string;
  key: string;
  purpose: string;
  destination: string;
  expiresAt: number;
}
type Scope = Omit<EnvironmentGrantBinding, 'expiresAt'>;
export interface EnvironmentGrant extends EnvironmentGrantBinding {
  requestId: string;
  revision: number;
  state: 'pending' | 'active' | 'denied' | 'revoked';
}
function scope(b: Scope) {
  return sql`host_id=${b.hostId} AND workspace_id=${b.workspaceId} AND session_id=${b.sessionId} AND caller=${b.caller} AND generation=${b.generation} AND target_id=${b.targetId} AND source_id=${b.sourceId} AND holder_id=${b.holderId} AND namespace=${b.namespace} AND key=${b.key} AND purpose=${b.purpose} AND destination=${b.destination}`;
}

function params(b: Scope) {
  const values = [
    b.hostId,
    b.workspaceId,
    b.sessionId,
    b.caller,
    b.generation,
    b.targetId,
    b.sourceId,
    b.holderId,
    b.namespace,
    b.key,
    b.purpose,
    b.destination,
  ];
  if (
    !Number.isSafeInteger(b.generation) ||
    b.generation < 1 ||
    values.some((v, i) => i !== 4 && (typeof v !== 'string' || !v.trim() || v.length > 1024))
  )
    throw new Error('Incomplete environment grant.');
  return values;
}
const operationName = 'environment.useCredential';
const owner = '@agimon-ai/po-environment';

/** Host-private. The broker supplies the actual selected source and holder, not hints from the agent. */
export function createEnvironmentGrants(store: EnvironmentStore, now: () => number = Date.now) {
  function checkExpiry(expiresAt: number) {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now() || !Number.isFinite(new Date(expiresAt).getTime()))
      throw new Error('Environment grant expired.');
  }
  function lookup(b: Scope, expiry?: number, create = false) {
    params(b);
    return store.transaction(async (tx, session) => {
      const { snapshot, effective } = await session(b.sessionId);
      if (
        effective.generation !== b.generation ||
        ![b.targetId, b.sourceId].every((id) => snapshot.profiles.some((p) => p.id === id))
      )
        throw new Error('Environment grant target or session changed.');
      if (expiry !== undefined) checkExpiry(expiry);
      const t = queries(tx);
      const [existing] = await t
        .selectGrant(desc(sql`rowid`))
        .where(sql`${scope(b)} AND expires_at ${expiry === undefined ? sql`>` : sql`=`} ${expiry ?? now()}`)

        .limit(1);

      if (existing || !create || expiry === undefined) return existing;
      // Reserve before submitting outside the transaction. Concurrent retries share the approval service's durable pin deduplication.
      const requestId = 'new:' + crypto.randomUUID();
      return (
        await t.insertGrant({ ...b, requestId, expiresAt: expiry, revision: 1, state: 'pending' }).returning()
      )[0];
    });
  }
  async function approve(
    input: EnvironmentGrantBinding,
    approval: PoApprovalService,
    assertAvailable: () => void,
  ): Promise<EnvironmentGrant> {
    assertAvailable();
    if (!approval.grantDecisionStatus || !approval.commitHookGrants)
      throw new Error('Durable environment approvals unavailable.');
    const b = { ...input };
    checkExpiry(b.expiresAt);
    const row = await lookup(b, b.expiresAt, true);
    if (!row) throw new Error('Environment request unavailable.');
    assertAvailable();
    if (row.state !== 'pending') return row;
    const key = { sessionId: b.sessionId, owner, operationName, pin: JSON.stringify([...params(b), b.expiresAt]) };
    let requestId = row.requestId;
    if (requestId.startsWith('new:')) {
      const { requestId: reservation, state, revision, ...binding } = row;
      const { id } = await approval.submit({
        sessionId: b.sessionId,
        toolCallId: reservation,
        operation: { kind: 'grant', name: operationName },
        requirement: 'human',
        input: key,
        description: {
          ownerOnly: true,
          source: 'Environments',
          title: 'Allow this plugin to use a credential?',
          summary:
            'Allow this plugin to use the specified credential for this purpose and destination until ' +
            new Date(b.expiresAt).toISOString() +
            '. Revocation stops future uses, not work already sent.',
          content: JSON.stringify(binding, null, 2),
        },
      });
      if (!id || id.startsWith('new:')) throw new Error('Invalid approval receipt.');
      await store.transaction(async (tx) => {
        await queries(tx)
          .updateGrant({ requestId: id })
          .where(sql`request_id=${reservation} AND revision=${revision} AND state=${state}`);
      });
      requestId = id;
    }
    assertAvailable();
    const status = await approval.grantDecisionStatus(requestId);
    assertAvailable();
    checkExpiry(b.expiresAt);
    if (!status) throw new Error('Environment approval unavailable.');
    if (status === 'pending' || status === 'approved') {
      const pending = await lookup(b, b.expiresAt);
      if (!pending || pending.requestId !== requestId) throw new Error('Environment request changed.');
      return pending;
    }
    const allowed = status === 'minted' && (await approval.commitHookGrants([key]));
    // A spent or missing hook cannot prove activation. Close only the original pending
    // revision so a simultaneous activation or revocation that committed first wins.
    const interrupted = status === 'spent' || (status === 'minted' && !allowed);
    return store.transaction(async (tx, session) => {
      const { effective } = await session(b.sessionId);
      checkExpiry(b.expiresAt);
      assertAvailable();
      if (effective.generation !== b.generation) throw new Error('Session changed.');
      const t = queries(tx);
      await t
        .updateGrant({ revision: sql`revision+1`, state: allowed ? 'active' : interrupted ? 'revoked' : 'denied' })
        .where(sql`request_id=${requestId} AND revision=${row.revision} AND state='pending'`);
      const [grant] = await t
        .selectGrant()
        .where(sql`request_id=${requestId} AND ${scope(b)} AND expires_at=${b.expiresAt}`);

      if (!grant) throw new Error('Environment request changed.');
      return grant;
    });
  }
  return {
    approve,
    find: (binding: Scope) => lookup({ ...binding }),
    async assertActive(input: EnvironmentGrantBinding) {
      const b = { ...input };
      const grant = await lookup(b, b.expiresAt);
      checkExpiry(b.expiresAt);
      if (grant?.state !== 'active') throw new Error('Environment access not granted.');
    },
    list(hostId: string) {
      return store.transaction(async (tx) =>
        queries(tx)
          .selectGrant(sql`expires_at,request_id`)
          .where(sql`host_id=${hostId} AND state IN ('pending','active') AND expires_at>${now()}`),
      );
    },
    revoke(requestId: string, revision: number, hostId: string) {
      return store.transaction(async (tx) => {
        const [revoked] = await queries(tx)
          .updateGrant({ state: 'revoked', revision: sql`revision+1` })
          .where(
            sql`request_id=${requestId} AND revision=${revision} AND host_id=${hostId} AND state IN ('active','pending')`,
          )
          .returning();

        if (!revoked) throw new Error('Environment grant changed.');
        return revoked;
      });
    },
  };
}
