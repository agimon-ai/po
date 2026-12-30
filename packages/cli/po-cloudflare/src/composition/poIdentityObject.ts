import { nonPortableConfigText } from '@agimon-ai/po-config/config';
import { DurableObject } from 'cloudflare:workers';
import { spacePersonKey } from 'virtual:po-worker-bindings';

import type { IdentityEnvironment, createIdentityHome } from '../../workerIdentity';
import { DoDeadlines } from './doDeadlines';
import { DurableObjectDatabase } from './durableObjectDatabase';
import { defaultEdgeLogger } from './edgeLogger';
import { edgeEvent, type EdgeTelemetryBindings } from './eventTelemetry';
import { workerWebSecurityCrypto } from './platform';
import type { PoNetworkObject } from './poNetworkObject';
import type { PoOwnerObject } from './poOwnerObject';
import { verifiedStorageIssuers } from './storageLayout';

const workerIdentity = () => import('virtual:po-worker-identity').then(({ default: loadIdentity }) => loadIdentity());
type IdentityHome = Awaited<ReturnType<typeof createIdentityHome>>;

export interface PoIdentityEnv extends IdentityEnvironment, EdgeTelemetryBindings {
  readonly PO_OWNER: DurableObjectNamespace<PoOwnerObject>;
  readonly PO_NETWORKS: DurableObjectNamespace<PoNetworkObject>;
  readonly PO_IDENTITY: DurableObjectNamespace<PoIdentityObject>;
}

/** One durable identity home per configured issuer. No session-selected tenant identifiers. */
export class PoIdentityObject extends DurableObject<PoIdentityEnv> {
  readonly #deadlines = new DoDeadlines(this.ctx.storage);
  #refresh = Promise.resolve();
  #home: Promise<Awaited<ReturnType<typeof createIdentityHome>>> | undefined;

  override fetch(request: Request): Promise<Response> {
    return edgeEvent(this.env, this.ctx, 'identity', 'fetch', () => this.#fetch(request));
  }

  async #fetch(request: Request): Promise<Response> {
    if (!this.env.PO_IDENTITY_ISSUER || !this.env.PO_IDENTITY_JWT_KEY_WRAP)
      return new Response('Identity home is not configured', { status: 503 });
    const home = await this.#boot();
    try {
      const { identityWebResponse } = await workerIdentity();
      return (await identityWebResponse(request, home, undefined, { pairing: false })) ?? (await home.fetch(request));
    } finally {
      await this.#scheduleAlarm(home);
    }
  }

  async networkRoster(subject: string, networkId: string) {
    return (await this.#boot()).networkRoster(subject, networkId);
  }

  async memberRosterView(
    subject: string,
    networkId: string,
    snapshot: Parameters<IdentityHome['memberRosterView']>[2],
  ) {
    return (await this.#boot()).memberRosterView(subject, networkId, snapshot);
  }

  async rosterIssuerPublicKey() {
    return (await this.#boot()).rosterIssuerPublicKey();
  }

  async rosterPins(subject: string, networkId: string) {
    return (await this.#boot()).rosterPins(subject, networkId);
  }

  async registerCloudRosterHost(
    subject: string,
    networkId: string,
    host: { hostId: string; publicKey: string; endpoints?: string[] },
  ) {
    return (await this.#boot()).registerCloudRosterHost(subject, networkId, host);
  }

  async hostKey(networkId: string, hostId: string): Promise<string | undefined> {
    return (await this.#boot()).hostKey(networkId, hostId);
  }

  async sessionIncarnation(subject: string, org: string) {
    return (await (await this.#boot()).memberAuthState(subject, org))?.incarnation;
  }
  async orgRole(subject: string, org: string) {
    return (await this.#boot()).orgRole(subject, org);
  }

  /** One member's global settings document; refuses a subject that is not a member of the org. */
  async readMemberSettings(subject: string, org: string) {
    return (await this.#boot()).readMemberSettings(subject, org);
  }

  async federationAuthority(input: { issuer: string; subject: string; org: string; deviceKeyId: string }) {
    const authority = await (await this.#boot()).federationAuthority(input);
    return authority.trust === 'unknown' ? undefined : authority;
  }

  async allocateWorkspace(subject: string, org: string, intent?: { name?: string; coordinatorHome?: boolean }) {
    const home = await this.#boot();
    // RPC exceptions do not preserve custom status fields.
    const allocation = await home.allocateWorkspace(subject, org, intent).catch((error: unknown) => {
      if (error instanceof Error && 'status' in error && error.status === 429)
        return { error: 'workspace-limit' } as const;
      throw error;
    });
    if ('error' in allocation) return allocation;
    await this.#scheduleAlarm(home);
    return allocation;
  }

  async materializeWorkspaceAllocation(input: { orgId: string; workspaceId: string; jobId?: string }) {
    const home = await this.#boot();
    try {
      await home.materializeWorkspaceAllocation(input);
    } finally {
      await this.#scheduleAlarm(home);
    }
  }

  async listOrgWorkspaces(subject: string, org: string) {
    return (await this.#boot()).listOrgWorkspaces(subject, org);
  }

  async isWorkspaceAllocatedToOrg(subject: string, org: string, workspace: string) {
    return (await this.#boot()).isWorkspaceAllocatedToOrg(subject, org, workspace);
  }

  async overduePurges(now: number) {
    return (await this.#boot()).overduePurges(now);
  }

  async drainProvisioning(): Promise<void> {
    const home = await this.#boot();
    try {
      await home.drainOutbox();
    } finally {
      await this.#scheduleAlarm(home);
    }
  }

  override alarm(): Promise<void> {
    return edgeEvent(this.env, this.ctx, 'identity', 'alarm', () => this.#alarm());
  }

  async #alarm(): Promise<void> {
    const home = await this.#boot();
    const due = await this.#deadlines.due(Date.now());
    const names = new Set(due.map(([name]) => name));
    // Recovery already drains the outbox, including newly created jobs.
    if (names.has('recovery')) await home.runDueRecovery();
    else if (names.has('outbox')) await home.drainOutbox();
    if (names.has('retention')) await home.pruneExpiredEnvelopes();
    await this.#scheduleAlarm(home);
    for (const [name, slot] of due) {
      if (name === 'recovery' || name === 'outbox' || name === 'retention')
        await this.#deadlines.clearIfGen(name, slot.gen);
    }
  }

  #scheduleAlarm(home: IdentityHome) {
    // Serialize reads with slot writes so older snapshots cannot supersede newer ones.
    const refresh = this.#refresh.then(() => this.#refreshDeadlines(home));
    this.#refresh = refresh.catch((error) => {
      defaultEdgeLogger.warn('identity.deadline.refresh-failed', error instanceof Error ? error.name : typeof error);
    });
    return refresh;
  }

  async #refreshDeadlines(home: IdentityHome) {
    const recovery = await home.database.get<{ dueAt: number | null }>(
      'SELECT MIN(dueAt) AS dueAt FROM identity_recovery',
    );
    // Use a durable deadline: repeated fetches must not keep pushing the retry one minute away.
    const outbox = await home.database.get<{ dueAt: number | null }>(
      `SELECT MIN(dueAt) AS dueAt FROM (
         SELECT MIN(created_at)+60000 AS dueAt FROM identity_outbox WHERE next_attempt_at=0
         UNION ALL SELECT MIN(next_attempt_at) FROM identity_outbox WHERE next_attempt_at>0
         UNION ALL SELECT MIN(max_lease_expires_at) FROM revocation_barriers WHERE state='draining'
       )`,
    );
    const retention = await home.database.get<{ dueAt: number | null }>(
      'SELECT MIN(expiresAt) AS dueAt FROM identity_envelope',
    );
    if (recovery?.dueAt != null) await this.#deadlines.set('recovery', recovery.dueAt);
    if (outbox?.dueAt != null) await this.#deadlines.set('outbox', outbox.dueAt);
    if (retention?.dueAt != null) await this.#deadlines.set('retention', retention.dueAt);
  }

  #boot() {
    this.#home ??= (async () => {
      // Loaded on first use: the sign-in engine is megabytes that no other object in this Worker needs at startup.
      const { createIdentityHome, identityConfiguration, portableRecoveryPbkdf2 } = await workerIdentity();
      const { config, email } = identityConfiguration(this.env);
      const database = new DurableObjectDatabase(this.ctx.storage);
      const home = await createIdentityHome(config, {
        crypto: workerWebSecurityCrypto,
        recoveryPbkdf2: portableRecoveryPbkdf2,
        sqlite: { abiVersion: 1, open: async () => database },
        email,
        validateMemberSettings: (content) => {
          nonPortableConfigText(content);
        },
        reportOverduePurge: (job) =>
          defaultEdgeLogger.error('Identity purge overdue', { id: job.id, dueAt: job.due_at, attempts: job.attempts }),
        purgePersonalOrg: (org) => this.env.PO_NETWORKS.get(this.env.PO_NETWORKS.idFromName(org)).purgePersonalOrg(org),
        purgeAccount: async ({ issuer, subject }) => {
          const owners = this.env.PO_OWNER;
          const issuers = verifiedStorageIssuers('v1', config.issuer, issuer);
          // Fence both historical roots even when one is still settling.
          const receipts = await Promise.all(
            issuers.map(async (spelling) => {
              const target = { issuer: spelling, subject };
              const key = await spacePersonKey(target);
              const result = await owners.get(owners.idFromName('account:' + key)).purgeAccount(target);
              if (result?.status === 'complete' && typeof result.receipt === 'string' && result.receipt.trim())
                return result.receipt;
              return undefined;
            }),
          );
          if (receipts.includes(undefined)) return { status: 'pending' };
          return { status: 'complete', receipt: JSON.stringify(receipts) };
        },
        materializeWorkspace: async (allocation) => {
          await this.env.PO_NETWORKS.get(this.env.PO_NETWORKS.idFromName(allocation.orgId)).materializeWorkspace(
            allocation,
          );
        },
        scheduleRecovery: async (dueAt) => {
          // Boot restores the persisted deadline even before the next fetch.
          if (dueAt !== undefined) await this.#deadlines.set('recovery', dueAt);
        },
      });
      await this.#scheduleAlarm(home);
      return home;
    })().catch((error: unknown) => {
      this.#home = undefined;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    });
    return this.#home;
  }
}
