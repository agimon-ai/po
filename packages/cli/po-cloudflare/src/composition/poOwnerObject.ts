import { hostArtifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { readPresetsView, withSettingsWrite, writePreset } from '@agimon-ai/po-config/presets';
// Self-host owner directory: one object per bearer-mode Worker. It holds the owner's signed-in browser
// sessions (hashed), the global failed-login lockout, the workspace and session list the web UI shows,
// and the Worker's provider credentials (sealed), which its sessions fetch per request.
import { createClientDeviceRegistry } from '@agimon-ai/po-core/clientDevices';
import type { PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { createHeadlessHub, type HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import {
  PO_API_CALLER_HEADERS,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  poApiCallerFrom,
  poSessionStarterFrom,
  type PoSessionStarter,
} from '@agimon-ai/po-core/packageApi';
import {
  BACKGROUND_CONTEXT,
  PO_SPACE_COORDINATOR_CONTRACT,
  PO_SPACE_CONTRACT,
  PO_SPACE_SESSIONS_CONTRACT,
  type PoSpaceSessionDirectory,
  readTextIfExists,
} from '@agimon-ai/po-core/platform';
import type { AuditHistoryPage, AuditStoreMutation, AuditStoreQuery } from '@agimon-ai/po-core/serverPlugin';
import {
  createTenantProfiles,
  parseCloudCredentialReferences,
  type CloudCredentialReference,
  PROFILE_MEMORY_POLICY_CONTRACT,
  PROFILE_TENANCY_CONTRACT,
  type MemberProfilePersona,
  type OrgProfilePin,
  type OrgProfilePinAction,
  type TenantProfileRef,
} from '@agimon-ai/po-profile';
import {
  PO_SCAFFOLD_AUTHORITY_CONTRACT,
  SCAFFOLD_TENANCY_CONTRACT,
  type ScaffoldAuthorityCommitInput,
  type ScaffoldSetScope,
} from '@agimon-ai/po-scaffold';
import {
  createAccountVault,
  type VaultAccountOperation,
  type VaultAccountRequest,
  createVaultBroker,
  PO_VAULT_BROKER_CONTRACT,
  PO_VAULT_CONTRACT,
  providePluginVaults,
  serveVaultSettings,
  type Vault,
} from '@agimon-ai/po-vault';
import { DurableObject } from 'cloudflare:workers';
import { Effect } from 'effect';
import { makeHostRuntime } from 'virtual:po-host-entry';
import {
  CALENDAR_CLOUD_ROOT_SERVICE,
  PO_BROWSE_REMOTE_CONTRACT,
  PO_LOG_HOST_USAGE_CONTRACT,
  PO_LOG_METRICS_CONTRACT,
  canonicalCalendarJson,
  openLogMetricsStore,
  createUnsupportedLogMetricsService,
  readSavedMcpState,
  spacePersonKey,
} from 'virtual:po-worker-bindings';

import type {
  CalendarCloudRequest,
  CalendarJobReservation,
  CalendarProfileGrant,
  CalendarVerifiedWorkerContext,
  CalendarWorkerRequest,
  HostUsageRow,
  LogMetricsService,
  RemoteBrowserStatus,
} from '../../workerBindings';
import { SpaceUploadError } from '../dataTypes/spaceUploadErrors';
import { accountWrite, accountStore, type AccountMount, type AccountAuthority } from './accountRows';
import { artifactPath } from './artifactPath';
import { IDLE_MS } from './browserSession';
import {
  openAuditAuthority,
  purgeAuditTrailTables,
  scheduleAuditRetention,
  type AuditCaller,
  type OpenAuditAuthority,
} from './cloudAuditTrail';
import {
  LOCAL_CALENDAR_CLIENT,
  openCalendarAuthority,
  type CalendarCaller,
  type CalendarDirectory,
  type CalendarSessionRpc,
  type CalendarWorkerLane,
  type OpenCalendarAuthority,
} from './cloudCalendar';
import { OwnerCodexRequests, ownerGenerateImage, ownerWebSearch, type CloudImageRequest } from './cloudCodexBackend';
import { identityStub, isOrgMember } from './cloudRouting';
import { DoDeadlines } from './doDeadlines';
import { DO_HOME, type FileRow } from './doFileSystem';
import { createEdgeLogger } from './edgeLogger';
import { edgeEvent } from './eventTelemetry';
import { drainJobReferences } from './jobDrain';
import { cloudAgentSnapshot, refreshCloudAgentCatalog, type HostedAgentResource } from './marketplaceAgents';
import { orgShelfController, orgStorageApply } from './orgShelf';
import { makeCloudflarePlatform } from './platform';
import { pluginActivation, pluginAdmissionSnapshot, seedPluginPresets } from './pluginActivation';
import { reloadPluginSessions, shouldAcknowledgePluginReload } from './pluginMigration';
import type { PoWorkerEnv } from './poSessionObject';
import {
  credentialGrantCurrent,
  credentialIncarnation,
  credentialVersion,
  readProfileCredentials,
  writeProfileCredentials,
} from './profileCredentials';
import { guardMemberProfiles, retireMemberHome, profileTenancy } from './profiles';
import { importProviderKey, openProviderOwner, type OwnerSearchPolicy, type ProviderOwnerEntry } from './providerOwner';
import { R2FileStore } from './r2FileStore';
import { orgShelfPrefix, purgePrefixesFor, r2Id, type PurgePrefix } from './r2Keys';
import { withAccountScaffolds, createOwnerScaffoldAuthority, ownerScaffoldRoutes, scaffoldTenancy } from './scaffolds';
import { loadEdgePackages, loadPackageResources } from './serverPackages';
import {
  createSessionAttentionTable,
  writeSessionAttention,
  type SessionAttention,
  type SessionAttentionRow,
} from './sessionAttention';
import {
  createOwnerSpaceCoordinator,
  createSpaceLockManager,
  spaceLockAccount,
  ownerSpaceRoutes,
  physicalSpaceCoordinatorKey,
  sameIssuer,
  sharedSpaceProvider,
} from './space';
import type { SpaceUploadOptions } from './spaceUpload';
import { storageAuthority } from './storageAuthority';
import { selectStorageLayout, verifiedStorageIssuers, type StorageLayout } from './storageLayout';
import type { StorageChange } from './storageLedger';
import { StoragePurge, type PurgeResult } from './storagePurge';
import type { TransferOp } from './transferOps';
import {
  chargeUsageSeconds,
  createUsageTables,
  holdUsageSlot,
  reserveComputerUsage,
  openUsageSlots,
  usageKind,
  type UsageKind,
} from './usageQuota';
import { createVaultTable, vaultRequest } from './vaultStore';
import { workflowDefinitionTable, type WorkflowLevel } from './workflowLibrary';

/** How long one owner sign-in lasts. */
export const OWNER_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
/** Failed sign-ins before the lockout, counted for every caller together. */
export const OWNER_LOGIN_ATTEMPTS = 10;
/** How long the lockout lasts once reached. */
export const OWNER_LOCKOUT_MS = 15 * 60_000;
/** The workspace every self-hosted Worker starts with. */
export const DEFAULT_WORKSPACE_ID = 'default';
const MAX_WORKSPACES = 32;
const MAX_SESSIONS = 500;
const MAX_OWNER_SESSIONS = 64;
const OWNER_ATTENTION_TABLE = 'owner_session_attention';
/** A member's own secrets, by name, beside the org's Vault page routes. */
const MEMBER_VAULT_PATH = '/api/plugins/vault/member/entries';

export type OwnerSignIn = { status: 'signed-in'; cookie: string } | { status: 'refused' } | { status: 'locked' };

/** `approvals` and `awaiting` are what the session last reported waiting on; null when it reported nothing. */
export type OwnerSessionRow = {
  id: string;
  name: string;
  created: string;
  approvals?: number | null;
  awaiting?: number | null;
};

const hash = async (value: string): Promise<string> =>
  btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))));

/** Binding-only. The Worker checks the token, Origin, Host and CSRF header before any call. */
export class PoOwnerObject extends DurableObject<PoWorkerEnv> {
  static readonly spacePersonKey = spacePersonKey;
  #clientDevices = createClientDeviceRegistry({
    load: async () => (await this.ctx.storage.get('client-devices')) ?? [],
    save: async (records) => {
      await this.ctx.storage.put('client-devices', records);
    },
  });
  async observeClientDevice(metadata: PoClientMetadata) {
    this.assertOrgOwner();
    return this.#clientDevices.observe(metadata);
  }
  async getClientDevice(deviceId: string) {
    this.assertOrgOwner();
    return this.#clientDevices.get(deviceId);
  }
  async flushClientDevices() {
    this.assertOrgOwner();
    return this.#clientDevices.flush();
  }
  async listClientDevices() {
    this.assertOrgOwner();
    return this.#clientDevices.list();
  }
  async renameClientDevice(deviceId: string, name: unknown) {
    this.assertOrgOwner();
    return this.#clientDevices.rename(deviceId, name);
  }
  #spaceLocks = createSpaceLockManager();
  #spaceLockOwner(coordinatorKey: string) {
    this.assertOrgOwner();
    const account = this.#layout === 'v2' && spaceLockAccount(coordinatorKey);
    const owners = this.env.PO_OWNER;
    return account ? owners.get(owners.idFromName('account:' + account)) : undefined;
  }
  async acquireSpaceLock(coordinatorKey: string): Promise<string> {
    const owner = this.#spaceLockOwner(coordinatorKey);
    return owner ? owner.accountAcquireSpaceLock(coordinatorKey) : this.#spaceLocks.acquire(coordinatorKey);
  }
  async releaseSpaceLock(coordinatorKey: string, leaseId: string): Promise<void> {
    const owner = this.#spaceLockOwner(coordinatorKey);
    if (owner) await owner.accountReleaseSpaceLock(coordinatorKey, leaseId);
    else this.#spaceLocks.release(coordinatorKey, leaseId);
  }
  accountAcquireSpaceLock(coordinatorKey: string): Promise<string> {
    this.#assertAccount(spaceLockAccount(coordinatorKey) ?? '');
    return this.#spaceLocks.acquire(coordinatorKey);
  }
  accountReleaseSpaceLock(coordinatorKey: string, leaseId: string): void {
    this.#assertAccount(spaceLockAccount(coordinatorKey) ?? '');
    this.#spaceLocks.release(coordinatorKey, leaseId);
  }
  #scaffoldAuthority = createOwnerScaffoldAuthority(this.ctx.storage);
  #assertOrgScaffold(input: { scope?: ScaffoldSetScope; domainKey?: string; tenantKey?: string }) {
    this.assertOrgOwner();
    if (this.#layout !== 'v2') return;
    if (
      input.scope === 'personal' ||
      (input.domainKey !== undefined && input.domainKey !== 'org:' + this.#org) ||
      (input.scope === 'host' && input.tenantKey !== 'host:' + this.#org)
    )
      throw new Error('Invalid org scaffold scope');
  }
  async scaffoldReadAdmission(ref: { tenantKey: string; scope: ScaffoldSetScope; sourceId: string }) {
    this.#assertOrgScaffold(ref);
    return await this.#scaffoldAuthority.readAdmission(ref, new AbortController().signal);
  }
  async scaffoldReadPointer(ref: { tenantKey: string; scope: ScaffoldSetScope; sourceId: string }) {
    this.#assertOrgScaffold(ref);
    return await this.#scaffoldAuthority.readPointer!(ref, new AbortController().signal);
  }
  async scaffoldReadSettings(ref: { tenantKey: string; scope: ScaffoldSetScope }) {
    this.#assertOrgScaffold(ref);
    return await this.#scaffoldAuthority.readSettings!(ref, new AbortController().signal);
  }
  async scaffoldAcquireLease(input: { domainKey: string; keys: readonly string[]; staleMs: number }) {
    this.#assertOrgScaffold(input);
    return await this.#scaffoldAuthority.acquireLease(input, new AbortController().signal);
  }
  async scaffoldReleaseLease(input: {
    domainKey: string;
    keys: readonly string[];
    leaseToken: string;
    expectedGeneration: number;
  }) {
    this.#assertOrgScaffold(input);
    await this.#scaffoldAuthority.releaseLease(input, new AbortController().signal);
  }
  async scaffoldCommitMutation(input: ScaffoldAuthorityCommitInput) {
    this.#assertOrgScaffold(input);
    return await this.#scaffoldAuthority.commitMutation(input, new AbortController().signal);
  }
  #providers?: Promise<ProviderOwnerEntry>;
  #host?: Promise<HeadlessHub>;
  #pluginSeed?: Promise<void>;
  #metrics?: Promise<LogMetricsService>;
  #calendar?: Promise<OpenCalendarAuthority>;
  #auditTrail?: OpenAuditAuthority;
  #platform?: Promise<Effect.Success<typeof makeCloudflarePlatform>>;
  /** The activation's one host runtime, built on first use; a failed build disposes it so the next call retries. */
  #platformOf(): Promise<Effect.Success<typeof makeCloudflarePlatform>> {
    return (this.#platform ??= (async () => {
      const bucket = this.env.PO_ARTIFACTS;
      const hosted = this.#layout === 'v2';
      const storage = {
        layout: this.#layout,
        ...(this.#org ? { org: this.#org } : {}),
        authority: (key: string) => this.#accountAuthority(key),
      };
      const mutations = bucket ? this.#orgStorage() : undefined;
      const shelf = hostArtifactRoot(artifactPath, {}, DO_HOME);
      const members = 'v2/orgs/' + this.#org + '/members/';
      const root = DO_HOME + '/.po/' + members.slice(0, -1);
      const runtime = makeHostRuntime({
        env: this.env,
        storage: this.ctx.storage,
        objectId: this.ctx.id.toString(),
        // The shelf its sessions move artifacts to, read by the host's Artifacts page, the Space page's folders, and
        // the Scaffolds page's org and personal sets.
        routes: [
          ...(bucket
            ? [
                {
                  root: shelf,
                  rows: new R2FileStore(bucket, shelf, this.#shelfPrefix(), this.ctx.storage, { mutations }),
                },
              ]
            : []),
          ...(hosted && bucket
            ? [{ root, rows: new R2FileStore(bucket, root, members, this.ctx.storage, { mutations }) }]
            : []),
          ...(this.env.PO_CLOUD_MODE === 'signed-in' && !this.#org
            ? []
            : [
                ...ownerSpaceRoutes(bucket, storage, this.ctx.storage, mutations),
                ...ownerScaffoldRoutes(bucket, storage, this.ctx.storage, mutations),
              ]),
        ],
      });
      try {
        return await runtime.runPromise(makeCloudflarePlatform);
      } catch (error) {
        this.#platform = undefined;
        await runtime.dispose();
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    })());
  }
  #vault: Vault = this.#vaultOf();
  readonly #codexRequests = new OwnerCodexRequests();
  readonly #searchPolicy?: OwnerSearchPolicy;
  readonly #logger: Pick<Console, 'warn'>;

  constructor(
    ctx: DurableObjectState,
    env: PoWorkerEnv,
    searchPolicy?: OwnerSearchPolicy,
    logger: Pick<Console, 'warn'> = createEdgeLogger(env),
  ) {
    super(ctx, env);
    this.#searchPolicy = searchPolicy;
    this.#logger = logger;
    this.#layout = selectStorageLayout(ctx.storage.sql, this.storageLayout());
    // An account activation never initializes the owner schema. Recheck the persisted org against
    // this DO's namespace id after eviction, even when the runtime omits the original name.
    const saved = ctx.storage.kv.get<string>('owner-org');
    if (saved !== undefined) this.bindOwnerOrg(saved);
    else if (ctx.id.name?.startsWith('org:')) this.bindOwnerOrg(ctx.id.name.slice(4));
    else if (this.#layout === 'v1' && ctx.id.equals(env.PO_OWNER.idFromName('owner'))) {
      this.#initializeOwner();
      this.#legacyOwner = true;
    }
  }

  readonly #layout: StorageLayout;
  #org?: string;
  #legacyOwner = false;
  #workflows?: ReturnType<typeof workflowDefinitionTable>;
  #pluginReloadGeneration = 0;

  protected storageLayout(): StorageLayout {
    return 'v1';
  }

  bindOwnerOrg(org: string): void {
    if (typeof org !== 'string' || !this.ctx.id.equals(this.env.PO_OWNER.idFromName('org:' + r2Id(org))))
      throw new Error('Owner org mismatch');
    if (this.#org === org) return;
    this.#initializeOwner();
    if (this.ctx.storage.kv.get('owner-org') !== org) this.ctx.storage.kv.put('owner-org', org);
    this.#org = org;
  }

  async purgeAccount(input: { issuer: string; subject: string; rawIssuer?: string }): Promise<PurgeResult> {
    verifiedStorageIssuers(this.#layout, this.env.PO_IDENTITY_ISSUER, input.issuer);
    if (!input.subject || typeof input.subject !== 'string') throw new Error('Missing subject');
    const key = await spacePersonKey({ issuer: input.issuer, subject: input.subject });
    return this.#purgeAuthority('account', key);
  }

  async drainJobRefs(org: string, workspaceId: string, sessionId?: string): Promise<void> {
    if (this.#layout !== 'v2' || !this.ctx.id.equals(this.env.PO_OWNER.idFromName('org:' + r2Id(org))))
      throw new Error('Wrong job authority');
    if (this.ctx.storage.kv.get('owner-purge-receipt')) return;
    drainJobReferences(this.ctx.storage, org, r2Id(workspaceId), sessionId === undefined ? '' : r2Id(sessionId));
  }

  async purgeOrg(org: string): Promise<PurgeResult> {
    return this.#purgeAuthority('org', org);
  }

  protected async purgeMember(org: string, userId: string, retiredIncarnation: number): Promise<PurgeResult> {
    if (this.#layout !== 'v2' || this.#org !== org) throw new Error('Wrong owner');
    const prefixes = purgePrefixesFor('v2', 'hosted', 'member', {
      orgId: org,
      memberId: userId,
      incarnation: retiredIncarnation,
    });
    const purge = new StoragePurge(this.ctx.storage, JSON.stringify(['member', org, userId, retiredIncarnation]));
    purge.begin();
    // A member sweep is itself a writer under the parent org barrier.
    const { storage } = this.ctx;
    const parent = new StoragePurge(
      storage,
      'org:' + org,
      () => !!storage.kv.get('owner-purge') || !!storage.kv.get('team-deleted'),
    );
    const { PO_ARTIFACTS, PO_REGISTRIES }: Parameters<StoragePurge['step']>[1] = this.env;
    return this.#sweep(purge, prefixes, {
      PO_ARTIFACTS: PO_ARTIFACTS && parent.guard('PO_ARTIFACTS', PO_ARTIFACTS),
      PO_REGISTRIES: PO_REGISTRIES && parent.guard('PO_REGISTRIES', PO_REGISTRIES),
    });
  }

  async #sweep(
    purge: StoragePurge,
    prefixes: PurgePrefix[],
    buckets: Parameters<StoragePurge['step']>[1] = this.env,
  ): Promise<PurgeResult> {
    const deadlines = new DoDeadlines(this.ctx.storage);
    const schedule = (at: number) => deadlines.set('purge', at);
    let result: PurgeResult = { status: 'pending' };
    // Budget one populated page per prefix plus both empty passes. Larger sweeps resume on the purge lane.
    for (let i = 0; i < 3 * prefixes.length && result.status === 'pending'; i++)
      result = await purge.step(prefixes, buckets, schedule);
    return result;
  }

  async #purgeAuthority(kind: 'account' | 'org', key: string): Promise<PurgeResult> {
    const storage = this.ctx.storage;
    const hosted = this.#layout === 'v2';
    const account = kind === 'account';
    const legacy = !account && !hosted;
    if (
      legacy
        ? !this.#legacyOwner || key !== this.ctx.id.toString() || this.env.PO_CLOUD_MODE === 'signed-in'
        : !this.ctx.id.equals(this.env.PO_OWNER.idFromName(kind + ':' + r2Id(key)))
    )
      throw new Error('Wrong purge authority');
    const prefixes = purgePrefixesFor(
      this.#layout,
      hosted ? 'hosted' : account ? 'signed-in' : 'bearer',
      kind,
      account ? { personKey: key } : legacy ? { ownerDoId: key } : { orgId: key },
    );
    const purge = new StoragePurge(storage, kind + ':' + key);
    const saved = storage.kv.get<string>('owner-purge-receipt');
    if (saved) return { status: 'complete', receipt: saved };
    await new DoDeadlines(storage).set('purge', Date.now() + 5000);
    storage.transactionSync(() => {
      storage.kv.put('owner-purge', { kind, key });
      this.#auditTrail = undefined;
      purgeAuditTrailTables(storage.sql);
      purge.begin();
    });
    for (const socket of this.ctx.getWebSockets()) socket.close(1008, 'Deleted');
    if (hosted && !account) drainJobReferences(storage, key);
    if (legacy) {
      for (const row of storage.sql
        .exec<{ id: string; workspace: string }>('SELECT id,workspace FROM owner_sessions_list')
        .toArray())
        await this.#purge(row.workspace, row.id);
    }
    const result = await this.#sweep(purge, prefixes);
    if (result.status !== 'complete') return result;
    // Keep the durable fence throughout cleanup, including an eviction between batches.
    const keep = new Set(['owner-purge', 'owner-org', 'team-deleted', 'owner-purge-receipt']);
    for (;;) {
      const batch = await storage.list({ limit: 128 });
      const keys = [...batch.keys()].filter((key) => !keep.has(key));
      if (!keys.length) break;
      await storage.delete(keys);
    }
    storage.transactionSync(() => {
      storage.sql.exec('PRAGMA defer_foreign_keys = ON');
      const tables = storage.sql.exec<{ name: string; type: string }>('PRAGMA table_list').toArray();
      for (const kind of ['view', 'virtual', 'table'])
        for (const { name, type } of tables) {
          if (type !== kind || /^(sqlite_|_cf_|__miniflare_do_name$)/i.test(name)) continue;
          storage.sql.exec(
            (kind === 'view' ? 'DROP VIEW' : 'DROP TABLE') + ' IF EXISTS "' + name.replaceAll('"', '""') + '"',
          );
        }
      storage.kv.put('owner-purge-receipt', result.receipt);
    });
    await storage.deleteAlarm();
    return result;
  }

  protected assertOrgOwner(): void {
    if (this.ctx.storage.kv.get('owner-purge')) throw new Error('Deleted owner');
    if (!this.#org && !this.#legacyOwner) throw new Error('Org owner required');
  }

  #assertAccount(key: string) {
    if (this.ctx.storage.kv.get('owner-purge')) throw new Error('Deleted account');
    if (typeof key !== 'string' || !this.ctx.id.equals(this.env.PO_OWNER.idFromName('account:' + r2Id(key))))
      throw new Error('Account owner mismatch');
  }

  #accountAuthority(key: string): AccountAuthority {
    const owner = this.env.PO_OWNER;
    return owner.get(owner.idFromName('account:' + r2Id(key)));
  }

  #storage?: ReturnType<typeof storageAuthority>;

  #accountStorage(key: string) {
    this.#assertAccount(key);
    if (!this.env.PO_ARTIFACTS) throw new Error('Account storage unavailable');
    // A verified legacy issuer spelling has its own account DO and separate historical roots.
    if (this.ctx.storage.kv.get('owner-account') !== key) this.ctx.storage.kv.put('owner-account', key);
    return (this.#storage ??= storageAuthority(
      this.ctx.storage,
      new StoragePurge(this.ctx.storage, `account:${key}`, () => !!this.ctx.storage.kv.get('owner-purge')).guard(
        'PO_ARTIFACTS',
        this.env.PO_ARTIFACTS,
      ),
      `account:${key}`,
    ));
  }

  #shelfPrefix() {
    return this.#layout === 'v2' ? orgShelfPrefix(this.#org!) : this.ctx.id.toString() + '/shelf/';
  }

  #orgStorage(org: string = this.#org ?? this.ctx.id.toString()) {
    this.assertOrgOwner();
    if (org !== (this.#org ?? this.ctx.id.toString())) throw new Error('Owner org mismatch');
    if (!this.env.PO_ARTIFACTS) throw new Error('Org storage unavailable');
    if (this.#storage) return this.#storage;
    const { storage } = this.ctx;
    const blocked = () => !!storage.kv.get('owner-purge') || !!storage.kv.get('team-deleted');
    const bucket = new StoragePurge(storage, 'org:' + org, blocked).guard('PO_ARTIFACTS', this.env.PO_ARTIFACTS);
    return (this.#storage = storageAuthority(
      storage,
      this.#layout === 'v2'
        ? guardMemberProfiles(
            storage,
            org,
            bucket,
            (subject, incarnation) =>
              blocked() || (storage.kv.get<number>('member_revoked_incarnation:' + subject) ?? 0) >= incarnation,
          )
        : bucket,
      `org:${org}`,
    ));
  }

  #shelf(org: string) {
    r2Id(org);
    const mutations = this.#orgStorage(org);
    const scaffolds = this.#layout === 'v2' ? 'v2/orgs/' + org + '/shared/scaffolds/' : 'scaffolds/orgs/' + org + '/';
    return orgShelfController(mutations, [this.#shelfPrefix(), scaffolds]);
  }

  async orgShelfHidden(org: string, key: string) {
    return this.#shelf(org).hidden(key);
  }
  async orgShelfPut(
    org: string,
    key: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    options?: R2PutOptions,
    peer?: string,
  ) {
    return this.#shelf(org).put(key, body, size, options, peer);
  }
  async orgShelfDelete(org: string, key: string, version?: string, peer?: string) {
    return this.#shelf(org).delete(key, version, peer);
  }
  async orgStorageApply(org: string, writerId: string, sequence: number, changes: readonly StorageChange[]) {
    r2Id(org);
    const storage = this.#orgStorage(org);
    const prefix = this.#layout === 'v2' ? 'v2/orgs/' + org + '/workspaces/' : org + '/sessions/';
    return orgStorageApply(storage, prefix, writerId, sequence, changes);
  }

  #accountRows(mount: AccountMount) {
    const mutations = this.#accountStorage(mount.personKey);
    return accountStore(this.env.PO_ARTIFACTS!, this.#layout, mount, this.ctx.storage, mutations);
  }
  async accountPin(mount: AccountMount, key: string) {
    return this.#accountRows(mount).transfer!.pin(key);
  }
  async accountOpenPinned(mount: AccountMount, op: TransferOp) {
    return this.#accountRows(mount).transfer!.openPinned(op);
  }
  async accountPublishExclusive(mount: AccountMount, op: TransferOp, stream: ReadableStream<Uint8Array>) {
    return this.#accountRows(mount).transfer!.publishExclusive(op, stream);
  }
  async accountProbe(mount: AccountMount, op: TransferOp) {
    const result = await this.#accountRows(mount).transfer!.probe(op);
    return result ? { customMetadata: result.customMetadata ?? {} } : null;
  }
  async accountDeletePinned(mount: AccountMount, op: TransferOp) {
    return this.#accountRows(mount).transfer!.deletePinned(op);
  }
  async accountUpload(
    mount: AccountMount,
    target: string,
    body: ReadableStream<Uint8Array>,
    options: Omit<SpaceUploadOptions, 'signal'>,
  ) {
    try {
      return await this.#accountRows(mount).writeSpaceStream!(target, body, options);
    } catch (error) {
      if (error instanceof SpaceUploadError) return { status: error.status, message: error.message };
      throw error;
    }
  }
  accountGet(mount: AccountMount, target: string) {
    return this.#accountRows(mount).get(target);
  }
  accountChildren(mount: AccountMount, target: string) {
    return this.#accountRows(mount).children(target);
  }
  accountOpenRange(mount: AccountMount, row: FileRow, offset: number, length: number) {
    return this.#accountRows(mount).openRange!(row, offset, length);
  }
  accountLoad(mount: AccountMount, row: FileRow) {
    return this.#accountRows(mount).load(row);
  }
  accountPut(mount: AccountMount, target: string, kind: FileRow['kind'], data: Uint8Array | null, onlyNew?: boolean) {
    return accountWrite(this.#accountRows(mount).put(target, kind, data, onlyNew));
  }
  accountMove(mount: AccountMount, source: string, destination: string, onlyNew?: boolean) {
    return accountWrite(this.#accountRows(mount).move(source, destination, onlyNew));
  }
  accountDelete(mount: AccountMount, target: string) {
    return accountWrite(this.#accountRows(mount).delete(target));
  }

  accountScaffoldReadAdmission(key: string, input: Parameters<AccountAuthority['accountScaffoldReadAdmission']>[1]) {
    this.#assertAccount(key);
    if (input.scope !== 'personal' || input.tenantKey !== 'personal:' + key) throw new Error('Invalid account tenant');
    return this.#scaffoldAuthority.readAdmission!(input, new AbortController().signal);
  }
  accountScaffoldReadPointer(key: string, input: Parameters<AccountAuthority['accountScaffoldReadPointer']>[1]) {
    this.#assertAccount(key);
    if (input.scope !== 'personal' || input.tenantKey !== 'personal:' + key) throw new Error('Invalid account tenant');
    return this.#scaffoldAuthority.readPointer!(input, new AbortController().signal);
  }
  accountScaffoldReadSettings(key: string, input: Parameters<AccountAuthority['accountScaffoldReadSettings']>[1]) {
    this.#assertAccount(key);
    if (input.scope !== 'personal' || input.tenantKey !== 'personal:' + key) throw new Error('Invalid account tenant');
    return this.#scaffoldAuthority.readSettings!(input, new AbortController().signal);
  }
  accountScaffoldAcquireLease(key: string, input: Parameters<AccountAuthority['accountScaffoldAcquireLease']>[1]) {
    this.#assertAccount(key);
    if (input.domainKey !== 'account:' + key) throw new Error('Invalid account domain');
    return this.#scaffoldAuthority.acquireLease!(input, new AbortController().signal);
  }
  accountScaffoldReleaseLease(key: string, input: Parameters<AccountAuthority['accountScaffoldReleaseLease']>[1]) {
    this.#assertAccount(key);
    if (input.domainKey !== 'account:' + key) throw new Error('Invalid account domain');
    return this.#scaffoldAuthority.releaseLease!(input, new AbortController().signal);
  }
  accountScaffoldCommitMutation(key: string, input: Parameters<AccountAuthority['accountScaffoldCommitMutation']>[1]) {
    this.#assertAccount(key);
    if (input.scope !== 'personal' || input.tenantKey !== 'personal:' + key) throw new Error('Invalid account tenant');
    if (input.domainKey !== 'account:' + key) throw new Error('Invalid account domain');
    return this.#scaffoldAuthority.commitMutation!(input, new AbortController().signal);
  }
  #initializeOwner() {
    const ctx = this.ctx;
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS owner_cookies (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS owner_lockout (id INTEGER PRIMARY KEY CHECK (id = 1), failures INTEGER NOT NULL, locked_until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS owner_workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS owner_sessions_list (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS owner_session_presets (
        session TEXT PRIMARY KEY REFERENCES owner_sessions_list(id) ON DELETE CASCADE, preset TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS owner_sessions_workspace_created ON owner_sessions_list(workspace, created);
      INSERT OR IGNORE INTO owner_workspaces (id, name) VALUES ('${DEFAULT_WORKSPACE_ID}', 'Default');
      INSERT OR IGNORE INTO owner_lockout (id, failures, locked_until) VALUES (1, 0, 0);
      CREATE TABLE IF NOT EXISTS owner_provider_import (id INTEGER PRIMARY KEY CHECK (id = 1));
      CREATE TABLE IF NOT EXISTS po_host_access_epochs (
        session_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        access_epoch INTEGER NOT NULL CHECK (access_epoch >= 0),
        PRIMARY KEY (session_id, actor_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS owner_runtime_sessions (workspace TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY (workspace, session));
    `);
    createVaultTable(ctx.storage.sql);
    createUsageTables(ctx.storage.sql);
    createSessionAttentionTable(ctx.storage.sql, OWNER_ATTENTION_TABLE);
    this.#workflows = workflowDefinitionTable(ctx.storage.sql);
  }

  /**
   * Records one sign-in attempt whose token the Worker already compared. The lockout is checked first,
   * so a locked Worker refuses even the right token, and check and count happen in one call.
   */
  async signIn(tokenMatched: boolean): Promise<OwnerSignIn> {
    this.assertOrgOwner();
    const now = this.now();
    const sql = this.ctx.storage.sql;
    const lock = sql.exec<{ failures: number; locked_until: number }>('SELECT * FROM owner_lockout').one();
    if (lock.locked_until > now) return { status: 'locked' };
    if (!tokenMatched) {
      const failures = lock.failures + 1;
      const locked = failures >= OWNER_LOGIN_ATTEMPTS;
      sql.exec(
        'UPDATE owner_lockout SET failures=?, locked_until=?',
        locked ? 0 : failures,
        locked ? now + OWNER_LOCKOUT_MS : 0,
      );
      return { status: locked ? 'locked' : 'refused' };
    }
    sql.exec('UPDATE owner_lockout SET failures=0, locked_until=0');
    sql.exec('DELETE FROM owner_cookies WHERE expires<=?', now);
    const extra = sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM owner_cookies').one().count;
    if (extra >= MAX_OWNER_SESSIONS)
      sql.exec(
        'DELETE FROM owner_cookies WHERE hash IN (SELECT hash FROM owner_cookies ORDER BY expires LIMIT ?)',
        extra - MAX_OWNER_SESSIONS + 1,
      );
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const cookie = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/u, '');
    sql.exec('INSERT INTO owner_cookies (hash, expires) VALUES (?, ?)', await hash(cookie), now + OWNER_SESSION_TTL_MS);
    return { status: 'signed-in', cookie };
  }

  async verify(cookie: string): Promise<boolean> {
    this.assertOrgOwner();
    if (!cookie) return false;
    return (
      this.ctx.storage.sql
        .exec('SELECT hash FROM owner_cookies WHERE hash=? AND expires>?', await hash(cookie), this.now())
        .toArray().length === 1
    );
  }

  async signOut(cookie: string): Promise<void> {
    this.assertOrgOwner();
    if (cookie) this.ctx.storage.sql.exec('DELETE FROM owner_cookies WHERE hash=?', await hash(cookie));
  }

  listWorkspaces(): { id: string; name: string }[] {
    this.assertOrgOwner();
    return this.ctx.storage.sql
      .exec<{ id: string; name: string }>('SELECT id, name FROM owner_workspaces ORDER BY id')
      .toArray();
  }

  createWorkspace(name: string | undefined): { id: string; name: string } | undefined {
    this.assertOrgOwner();
    const sql = this.ctx.storage.sql;
    if (sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM owner_workspaces').one().count >= MAX_WORKSPACES)
      return undefined;
    const id = crypto.randomUUID();
    const label = name?.slice(0, 256) || id;
    sql.exec('INSERT INTO owner_workspaces (id, name) VALUES (?, ?)', id, label);
    return { id, name: label };
  }

  hasWorkspace(workspaceId: string): boolean {
    this.assertOrgOwner();
    return this.ctx.storage.sql.exec('SELECT id FROM owner_workspaces WHERE id=?', workspaceId).toArray().length === 1;
  }

  listSessions(workspaceId: string): OwnerSessionRow[] {
    this.assertOrgOwner();
    return this.ctx.storage.sql
      .exec<OwnerSessionRow>(
        `SELECT l.id, l.name, l.created, a.approvals, a.awaiting FROM owner_sessions_list l
         LEFT JOIN ${OWNER_ATTENTION_TABLE} a ON a.session=l.id WHERE l.workspace=? ORDER BY l.created`,
        workspaceId,
      )
      .toArray();
  }

  getSession(workspaceId: string, sessionId: string): OwnerSessionRow | undefined {
    this.assertOrgOwner();
    return this.ctx.storage.sql
      .exec<OwnerSessionRow>(
        `SELECT l.id, l.name, l.created, a.approvals, a.awaiting FROM owner_sessions_list l
         LEFT JOIN ${OWNER_ATTENTION_TABLE} a ON a.session=l.id WHERE l.workspace=? AND l.id=?`,
        workspaceId,
        sessionId,
      )
      .toArray()[0];
  }

  /**
   * Binding-only, from this owner's sessions: what the session waits on the person for, shown in the session list.
   * Keyed by session alone, since a hosting wrapper keeps its session rows elsewhere; a purge clears it.
   */
  async ownerSessionAttention(sessionId: string, state: SessionAttention): Promise<void> {
    this.assertOrgOwner();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new Error('Invalid session');
    writeSessionAttention(this.ctx.storage.sql, OWNER_ATTENTION_TABLE, sessionId, state);
  }

  /** For a hosting wrapper's session list: the attention of each listed session that reported any. */
  async ownerSessionAttentionOf(sessionIds: readonly string[]): Promise<Record<string, SessionAttentionRow>> {
    this.assertOrgOwner();
    const rows: Record<string, SessionAttentionRow> = {};
    const bounded = sessionIds.slice(0, MAX_SESSIONS);
    const CHUNK_SIZE = 64;
    for (let offset = 0; offset < bounded.length; offset += CHUNK_SIZE) {
      const chunk = bounded.slice(offset, offset + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(',');
      const found = this.ctx.storage.sql
        .exec<SessionAttentionRow & { session: string }>(
          `SELECT session, approvals, awaiting FROM ${OWNER_ATTENTION_TABLE} WHERE session IN (${placeholders})`,
          ...chunk,
        )
        .toArray();
      for (const row of found) {
        rows[row.session] = { approvals: row.approvals, awaiting: row.awaiting };
      }
    }
    return rows;
  }

  createSession(workspaceId: string, name: string | undefined, preset?: string): OwnerSessionRow | undefined {
    this.assertOrgOwner();
    const sql = this.ctx.storage.sql;
    if (!this.hasWorkspace(workspaceId)) return undefined;
    if (sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM owner_sessions_list').one().count >= MAX_SESSIONS)
      return undefined;
    const row = { id: crypto.randomUUID(), name: '', created: new Date(this.now()).toISOString() };
    row.name = name?.slice(0, 256) || row.id;
    sql.exec(
      'INSERT INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
      row.id,
      workspaceId,
      row.name,
      row.created,
    );
    if (preset) sql.exec('INSERT INTO owner_session_presets (session, preset) VALUES (?, ?)', row.id, preset);
    return row;
  }

  /** Purges the session's own object first, so a failed purge leaves the row for a retry. */
  async deleteSession(workspaceId: string, sessionId: string): Promise<boolean> {
    this.assertOrgOwner();
    if (!this.getSession(workspaceId, sessionId)) return false;
    await this.#purge(workspaceId, sessionId);
    this.#auditAuthority().purgeDirectorySession(workspaceId, sessionId);
    this.ctx.storage.sql.exec('DELETE FROM owner_sessions_list WHERE workspace=? AND id=?', workspaceId, sessionId);
    this.ctx.storage.sql.exec(`DELETE FROM ${OWNER_ATTENTION_TABLE} WHERE session=?`, sessionId);
    return true;
  }

  /**
   * Purges every session's object before dropping the rows, so a failed purge leaves the workspace for a retry.
   * The Default workspace comes back empty the next time the object starts.
   */
  async deleteWorkspace(workspaceId: string): Promise<boolean> {
    this.assertOrgOwner();
    if (!this.hasWorkspace(workspaceId)) return false;
    for (const session of this.listSessions(workspaceId)) {
      await this.#purge(workspaceId, session.id);
      this.#auditAuthority().purgeDirectorySession(workspaceId, session.id);
      this.ctx.storage.sql.exec(`DELETE FROM ${OWNER_ATTENTION_TABLE} WHERE session=?`, session.id);
    }
    this.ctx.storage.sql.exec('DELETE FROM owner_sessions_list WHERE workspace=?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM owner_workspaces WHERE id=?', workspaceId);
    return true;
  }

  /** Binding-only hosted APIs. Browser authentication and roles are enforced by the admitting gateway. */
  fetch(request: Request): Promise<Response> {
    if (this.ctx.storage.kv.get('owner-purge')) return Promise.resolve(new Response('Gone', { status: 410 }));
    this.assertOrgOwner();
    return edgeEvent(this.env, this.ctx, 'owner', 'fetch', () => this.#fetch(request));
  }

  async #fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/settings/presets') || url.pathname.startsWith('/api/plugins/marketplace/'))
      await this.#ensurePlugins();
    if (url.pathname.startsWith('/api/plugins/plugin-settings/')) {
      const platform = await this.#platformOf();
      const { homeDirectory } = platform;
      const env = (cwd: string) => platform.env(cwd);
      await refreshCloudAgentCatalog(env('/workspace'), homeDirectory, platform.path, fetch);
    }
    if (url.pathname.startsWith('/api/plugins/marketplace/')) {
      const platform = await this.#platformOf();
      const { homeDirectory } = platform;
      const env = (cwd: string) => platform.env(cwd);
      const response = await pluginActivation(request, env('/workspace'), homeDirectory, platform.path, {
        nativeFeedbackVisible: async () =>
          this.env.PO_NATIVE_FEEDBACK === 'on' &&
          (await this.pluginAdmission()).admitted.includes('@agimon-ai/po-user-feedback') &&
          this.nativeFeedbackVisible(),
      });
      if (response.ok && request.method === 'POST') await this.#reloadSessionPlugins();
      return response;
    }
    if (url.pathname === '/api/client-devices' && request.method === 'GET')
      return Response.json({ devices: await this.listClientDevices() });
    const device = /^\/api\/client-devices\/([^/]+)$/.exec(url.pathname);
    if (device && request.method === 'PATCH') {
      const input = (await request.json()) as { deviceName?: unknown };
      const renamed = await this.renameClientDevice(decodeURIComponent(device[1]!), input?.deviceName);
      return renamed
        ? Response.json({ device: renamed })
        : Response.json({ error: 'Device not found or invalid name.' }, { status: 400 });
    }
    if (url.pathname === MEMBER_VAULT_PATH) return this.#memberVault(request, url);
    if (url.pathname === '/api/plugins/profile/management/credentials') return this.#profileCredentials(request, url);
    const api =
      /^\/api\/(?:settings(?=\/|$)|plugins\/(mcp|log|vault|plugin-settings|plan-modes|team-settings|artifacts|objectives|space|browse|calendar|scaffolds|profile)(?=\/|$))(.*)$/.exec(
        url.pathname,
      );
    if (api) {
      const basePath = api[1] ?? 'settings';
      if (
        (basePath === 'space' || basePath === 'scaffolds') &&
        (this.#layout === 'v2' || this.env.PO_CLOUD_MODE === 'signed-in')
      ) {
        const person = poSessionStarterFrom(poApiCallerFrom(request.headers));
        if (!person?.org || person.org !== this.#org) return new Response(null, { status: 403 });
        try {
          verifiedStorageIssuers(this.#layout, this.env.PO_IDENTITY_ISSUER, person.issuer);
        } catch {
          return new Response(null, { status: 403 });
        }
      }
      const forwarded = new Request(new URL((api[2] || '/') + url.search, url), request);
      const response =
        basePath === 'vault'
          ? await this.#orgVault(request, forwarded)
          : await (async () => {
              if (basePath === 'calendar') await (await this.#calendarAuthority()).refresh();
              return (await this.#globalHost()).requestApi({ scope: 'host' }, basePath, forwarded);
            })();
      if (
        response.ok &&
        request.method !== 'GET' &&
        request.method !== 'HEAD' &&
        ['mcp', 'plan-modes', 'settings', 'vault'].includes(basePath)
      )
        await this.#notifySettingsChanged();
      // Sessions pick their packages at boot, while the web UI reads presets on load: reload them so both agree.
      const changesPlugins =
        basePath === 'plugin-settings' || (basePath === 'settings' && url.pathname.startsWith('/api/settings/presets'));
      if (response.ok && request.method !== 'GET' && request.method !== 'HEAD' && changesPlugins)
        await this.#reloadSessionPlugins();
      return response;
    }
    try {
      const routes = (await this.#providerOwner()).routes;
      if (
        (url.pathname === '/model-tiers' || url.pathname === '/model-health') &&
        request.method !== 'GET' &&
        request.method !== 'HEAD' &&
        PO_API_CALLER_HEADERS.every((header) => !request.headers.has(header))
      ) {
        const headers = new Headers(request.headers);
        headers.set(PO_API_CALLER_LOCALITY_HEADER, 'local');
        headers.set(PO_API_CALLER_STEP_UP_HEADER, 'not-required');
        return routes.fetch(new Request(request, { headers }));
      }
      return routes.fetch(request);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 503 });
    }
  }

  /** A session registers its exact binding name so approval revocation can be pushed before a save returns. */
  registerHostedSession(workspaceId: string, sessionId: string): Promise<void> {
    this.assertOrgOwner();
    return edgeEvent(this.env, this.ctx, 'owner', 'rpc', () => this.#registerHostedSession(workspaceId, sessionId));
  }

  async #registerHostedSession(workspaceId: string, sessionId: string): Promise<void> {
    if (![workspaceId, sessionId].every((id) => /^[a-zA-Z0-9_-]{1,128}$/.test(id))) throw new Error('Invalid session');
    this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO owner_runtime_sessions (workspace, session) VALUES (?, ?)',
      workspaceId,
      sessionId,
    );
  }

  /** Binding-only, from this owner's sessions: one Calendar call, refused outside the calling session's reach. */
  async calendarCall(caller: CalendarCaller, request: CalendarCloudRequest) {
    this.assertOrgOwner();
    const authority = await this.#calendarAuthority(caller);
    if (request.setupDigest) {
      const identity = await this.calendarWorkerIdentity(caller, request.setupDigest);
      // A bearer-only self-host keeps its existing local Calendar. Hosted mounts require identity before this call.
      if (identity)
        return authority.machineCall(
          { ...identity, securityScope: JSON.stringify({ principal: identity.principal }) },
          request,
        );
    }
    return authority.call(caller, request);
  }

  /** Binding-only: a session object booted or was released, so Calendar knows whether to wake it. */
  async calendarPresence(caller: CalendarCaller, live: boolean): Promise<void> {
    this.assertOrgOwner();
    await (await this.#calendarAuthority(caller)).presence(caller, live);
  }

  /** Binding-only, from this owner's sessions: append one compact audit trail entry. */
  async auditAppend(caller: AuditCaller, mutation: AuditStoreMutation): Promise<void> {
    this.assertOrgOwner();
    await this.#auditAuthority(caller).append(caller, mutation);
  }

  /** Binding-only, from this owner's sessions: query compact audit trail history. */
  async auditHistory(caller: AuditCaller, query: AuditStoreQuery): Promise<AuditHistoryPage> {
    this.assertOrgOwner();
    return this.#auditAuthority(caller).history(caller, query);
  }

  /** Binding-only: permanently purge one session's private audit history and anonymize shared rows. */
  async auditPurgeSession(caller: AuditCaller, sessionId: string): Promise<void> {
    this.assertOrgOwner();
    await this.#auditAuthority(caller).purgeSession(caller, sessionId);
  }

  /** Bearer/self-host Workers retain memory; signed-in Cloud and hosted wrappers opt out. */
  protected profileMemoryEnabled(): boolean {
    this.assertOrgOwner();
    return this.env.PO_CLOUD_MODE !== 'signed-in';
  }

  /** A wrapping directory derives the creator and rechecks membership, never from caller-supplied JSON. */
  protected async calendarWorkerIdentity(
    _caller: CalendarCaller,
    _setupDigest: string,
  ): Promise<Omit<CalendarVerifiedWorkerContext, 'securityScope'> | undefined> {
    this.assertOrgOwner();
    // Bearer sessions have no recorded federation principal.
    return undefined;
  }

  /** Binding-only lane discovery. No scheduling owner RPC waits for execution. */
  async calendarWorkerLanes(caller: CalendarCaller, setupDigest: string): Promise<CalendarWorkerLane[]> {
    this.assertOrgOwner();
    const identity = await this.calendarWorkerIdentity(caller, setupDigest);
    if (!identity || identity.workspaceId !== caller.workspaceId || identity.setupDigest !== setupDigest) return [];
    return (await this.#calendarAuthority()).workerLanes(identity);
  }

  /** Binding-only: rederive identity and lane authorization on every start/settle/reconcile call. */
  async calendarWorkerCall(
    caller: CalendarCaller,
    context: CalendarVerifiedWorkerContext,
    request: CalendarWorkerRequest,
  ) {
    this.assertOrgOwner();
    const identity = await this.calendarWorkerIdentity(caller, context.setupDigest);
    // Existing receipts authorize their captured lane, even after the event selects another setup.
    if (
      !identity ||
      identity.workspaceId !== caller.workspaceId ||
      canonicalCalendarJson({ ...identity, securityScope: context.securityScope }) !== canonicalCalendarJson(context)
    )
      return { status: 'rejected' as const, reason: 'Calendar worker authorization is unavailable.' };
    return this.calendarWorker({ ...identity, securityScope: context.securityScope }, request);
  }

  /** Trusted machine context is verified by the admitting subclass, not supplied in request JSON. */
  protected async calendarMachineCall(
    context: CalendarVerifiedWorkerContext,
    request: CalendarCloudRequest,
    profileGrant?: CalendarProfileGrant,
  ) {
    this.assertOrgOwner();
    return (await this.#calendarAuthority()).machineCall(context, request, profileGrant);
  }

  /** Only the admitting hosted owner may return a captured grant to the source session worker. */
  protected async calendarReadProfileGrant(
    caller: CalendarCaller,
    reservation: CalendarJobReservation,
    snapshotDigest: string,
  ) {
    this.assertOrgOwner();
    return (await this.#calendarAuthority(caller)).readProfileGrant(
      reservation,
      caller.workspaceId,
      caller.sessionId,
      snapshotDigest,
    );
  }
  /** Trusted binding bridge. The admitting subclass verifies worker authorization first. */
  protected async calendarWorker(context: CalendarVerifiedWorkerContext, request: CalendarWorkerRequest) {
    this.assertOrgOwner();
    return (await this.#calendarAuthority()).worker(context, request);
  }

  override async alarm(): Promise<void> {
    const retired = this.ctx.storage.kv.get<{ kind: 'org' | 'account'; key: string }>('owner-purge');
    if (retired) {
      const deadlines = new DoDeadlines(this.ctx.storage);
      const slot = await deadlines.get('purge');
      if ((await this.#purgeAuthority(retired.kind, retired.key)).status === 'complete' && slot)
        await deadlines.clearIfGen('purge', slot.gen);
      return;
    }
    const account = this.ctx.storage.kv.get<string>('owner-account');
    if (account) this.#assertAccount(account);
    else this.assertOrgOwner();
    return edgeEvent(this.env, this.ctx, 'owner', 'alarm', () => this.#alarm());
  }

  protected clearCalendarDeadlines(): Promise<void> {
    this.assertOrgOwner();
    return new DoDeadlines(this.ctx.storage).reconcile({ calendar: null, 'calendar-worker': null, retention: null });
  }
  async #alarm(): Promise<void> {
    const deadlines = new DoDeadlines(this.ctx.storage);
    const due = await deadlines.due(Date.now());
    const account = this.ctx.storage.kv.get<string>('owner-account');
    for (const [name, slot] of due) {
      if (name === 'audit-retention') await scheduleAuditRetention(this.ctx.storage, slot.gen);
      if (name !== 'ledger-reconcile') continue;
      await (account ? this.#accountStorage(account) : this.#orgStorage()).recover();
      await deadlines.clearIfGen(name, slot.gen);
    }
    if (account || (due.length && due.every(([name]) => name === 'ledger-reconcile' || name === 'audit-retention')))
      return;
    // Legacy alarms have no slots. Opening the authority restores their schedule.
    await (await this.#calendarAuthority()).alarm();
    for (const [name, slot] of due) {
      if (name === 'calendar' || name === 'calendar-worker' || name === 'retention') {
        await deadlines.clearIfGen(name, slot.gen);
      }
    }
  }

  /** Where Calendar finds sessions. A hosting wrapper whose sessions live in its own directory overrides these. */
  protected async calendarResolveWorkspace(workspaceId: string) {
    this.assertOrgOwner();
    return this.ctx.storage.sql
      .exec<{ id: string; name: string }>('SELECT id,name FROM owner_workspaces WHERE id=?', workspaceId)
      .toArray()[0];
  }
  protected async calendarResolveSession(sessionId: string) {
    this.assertOrgOwner();
    return this.ctx.storage.sql
      .exec<{ sessionId: string; workspaceId: string; name: string }>(
        'SELECT id AS sessionId,workspace AS workspaceId,name FROM owner_sessions_list WHERE id=?',
        sessionId,
      )
      .toArray()[0];
  }
  protected async calendarDirectory(): Promise<CalendarDirectory> {
    this.assertOrgOwner();
    return {
      workspaces: this.listWorkspaces(),
      sessions: this.ctx.storage.sql
        .exec<{ id: string; workspace: string; name: string }>('SELECT id, workspace, name FROM owner_sessions_list')
        .toArray()
        .map((row) => ({ sessionId: row.id, workspaceId: row.workspace, name: row.name })),
    };
  }

  /** A self-hosted owner keeps no session creators, so `startedByOf` is for subclasses that do (hosted orgs). */
  protected async calendarCreateSession(
    workspaceId: string,
    name: string,
    _startedByOf?: string,
    _assignedProfile?: string,
  ): Promise<{ sessionId: string } | undefined> {
    this.assertOrgOwner();
    const row = this.createSession(workspaceId, name);
    return row && { sessionId: row.id };
  }

  /** The caller Calendar names when it calls into a session. */
  protected calendarCaller(workspaceId: string, sessionId: string): CalendarCaller {
    this.assertOrgOwner();
    return { workspaceId, sessionId };
  }

  protected calendarSessionName(target: CalendarCaller): string {
    this.assertOrgOwner();
    return `${target.workspaceId}/${target.sessionId}`;
  }

  protected spaceSessionDirectory(): PoSpaceSessionDirectory | undefined {
    this.assertOrgOwner();
    return undefined;
  }

  /**
   * Whether a person is still a member of an org, asked each time a caller's Shared space resolves. The signed-in engine
   * asks its identity object; a wrapping host whose members live elsewhere overrides this. A bearer owner has no orgs.
   */
  protected async spaceMember(subject: string, org: string): Promise<boolean> {
    this.assertOrgOwner();
    if (this.env.PO_CLOUD_MODE !== 'signed-in' || !this.env.PO_IDENTITY_ISSUER) return false;
    return isOrgMember(this.env, subject, org);
  }

  /**
   * A person's current role in an org, asked on every use: owners and admins edit the org's profiles, and only a
   * current member reaches any profile or their own private secrets. The signed-in engine asks its identity object; a
   * wrapping host overrides this.
   */
  protected async memberRole(subject: string, org: string): Promise<string | null | undefined> {
    this.assertOrgOwner();
    if (this.env.PO_CLOUD_MODE !== 'signed-in' || !this.env.PO_IDENTITY_ISSUER) return undefined;
    return identityStub(this.env).orgRole(subject, org);
  }

  /** Hosts with revocable membership override this to validate and partition each private home. */
  protected memberStorageKey(actor: PoSessionStarter): Promise<string> {
    this.assertOrgOwner();
    return spacePersonKey(actor);
  }

  protected retireMemberStorage(org: string, key: string) {
    this.assertOrgOwner();
    const sql = this.ctx.storage.sql;
    retireMemberHome(sql, org, key, this.#layout);
  }

  /**
   * The stamped member's own secrets, served by po-vault's settings routes as the unshared side: names only, never a
   * value. Anyone else, a caller from another issuer, or someone who left the org gets 404, so nothing is revealed.
   */
  async #credentialProfile(actor: PoSessionStarter, profile: TenantProfileRef, write = false) {
    const issuer = this.env.PO_IDENTITY_ISSUER;
    if (!issuer || !actor.org || !sameIssuer(actor.issuer, issuer)) throw new Error('Unavailable');
    const roles = (await this.memberRole(actor.subject, actor.org))?.split(',') ?? [];
    if (
      !roles.some((role) => ['member', 'owner', 'admin'].includes(role)) ||
      (write && profile.scope === 'org' && !roles.some((role) => ['owner', 'admin'].includes(role)))
    )
      throw new Error('Unavailable');
    const scope = await (await this.#globalHost()).sessionParentScope(undefined);
    const authority = scope.resolve(PROFILE_TENANCY_CONTRACT);
    const selected = await authority?.resolveLaunch(actor, profile);
    if (selected?.scope !== profile.scope || selected.id !== profile.id) throw new Error('Unavailable');
    return profile.scope === 'member' ? `${actor.org}:${await this.memberStorageKey(actor)}` : '';
  }

  async #credentialEntries(member?: string) {
    const entries = await this.#vaultOf(member).list();
    return Promise.all(
      entries.map(async (entry) => {
        const version = await credentialVersion(this.ctx.storage.sql, member, entry.namespace, entry.key);
        if (!version) throw new Error('Unavailable');
        return { ...entry, version };
      }),
    );
  }

  async #profileCredentials(request: Request, url: URL): Promise<Response> {
    const refused = () => Response.json({ error: 'Credential references unavailable.' }, { status: 404 });
    const actor = poSessionStarterFrom(poApiCallerFrom(request.headers));
    const scope = url.searchParams.get('scope');
    const id = url.searchParams.get('name');
    if (!actor?.org || (scope !== 'org' && scope !== 'member') || !id || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id))
      return refused();
    if (!['GET', 'PUT'].includes(request.method)) return new Response(null, { status: 405 });
    try {
      const profile: TenantProfileRef = { scope, id };
      const member = await this.#credentialProfile(actor, profile, request.method === 'PUT');
      const saved = readProfileCredentials(this.ctx.storage.sql, actor.org, member, id, scope);
      const orgEntries = await this.#credentialEntries();
      const ownEntries = scope === 'member' ? await this.#credentialEntries(member) : [];
      await this.#credentialProfile(actor, profile, request.method === 'PUT');
      const entries = [
        ...orgEntries.map((entry) => ({ ...entry, owner: 'org' as const })),
        ...ownEntries.map((entry) => ({ ...entry, owner: 'member' as const })),
      ];
      if (request.method === 'GET') return Response.json({ ...saved, entries });
      const text = await request.text();
      if (text.length > 32768) return Response.json({ error: 'Invalid credential references.' }, { status: 400 });
      const body = JSON.parse(text) as { revision?: unknown; references?: unknown };
      if (!Number.isSafeInteger(body.revision) || (body.revision as number) < 0)
        return Response.json({ error: 'Invalid credential references.' }, { status: 400 });
      let references: CloudCredentialReference[];
      try {
        references = parseCloudCredentialReferences(body.references, scope);
      } catch {
        return Response.json({ error: 'Invalid credential references.' }, { status: 400 });
      }
      if (
        references.some(
          (ref) =>
            !entries.some(
              (entry) =>
                entry.owner === ref.owner &&
                entry.namespace === ref.namespace &&
                entry.key === ref.key &&
                entry.revision === ref.revision &&
                entry.updatedAt === ref.updatedAt &&
                entry.version === ref.version,
            ),
        )
      )
        return Response.json({ error: 'A referenced secret changed or is unavailable.' }, { status: 409 });
      await this.#credentialProfile(actor, profile, true);
      if (!writeProfileCredentials(this.ctx.storage.sql, actor.org, member, id, body.revision as number, references))
        return Response.json({ error: 'Credential references changed. Reload and try again.' }, { status: 409 });
      return Response.json({ revision: (body.revision as number) + 1 });
    } catch {
      return refused();
    }
  }

  /** Value-free browser policy snapshot. Delivery still checks the live metadata and member on every use. */
  async cloudProfileCredentialOrigins(
    actor: PoSessionStarter,
    workspaceId: string,
    sessionId: string,
  ): Promise<string[]> {
    this.assertOrgOwner();
    try {
      if (!actor.org) return [];
      const personal = await this.admittedMemberProfile(actor.org, workspaceId, sessionId);
      if (personal && (personal.startedBy !== actor.subject || personal.starterIncarnation !== actor.incarnation))
        return [];
      const id = personal?.id ?? (await this.admittedOrgProfile(actor.org, workspaceId, sessionId));
      if (!id) return [];
      const scope = personal ? 'member' : 'org';
      const member = await this.#credentialProfile(actor, { scope, id });
      return [
        ...new Set(
          readProfileCredentials(this.ctx.storage.sql, actor.org, member, id, scope).references.flatMap(
            (entry) => entry.allowedOrigins,
          ),
        ),
      ];
    } catch {
      return [];
    }
  }

  /** Binding-only delivery. Identity comes from the live tool task, never from model arguments or session creator. */
  async resolveCloudProfileSecret(
    actor: PoSessionStarter,
    workspaceId: string,
    sessionId: string,
    alias: string,
    origin: string,
  ): Promise<{ value: string } | { error: string }> {
    this.assertOrgOwner();
    const refused = { error: 'Profile secret resolution failed.' };
    if (!actor?.org || !workspaceId || !sessionId) return refused;
    try {
      const admission = async (): Promise<TenantProfileRef> => {
        const personal = await this.admittedMemberProfile(actor.org!, workspaceId, sessionId);
        if (personal) {
          if (personal.startedBy !== actor.subject || personal.starterIncarnation !== actor.incarnation)
            throw new Error('Unavailable');
          return { scope: 'member', id: personal.id };
        }
        const id = await this.admittedOrgProfile(actor.org!, workspaceId, sessionId);
        if (!id) throw new Error('Unavailable');
        return { scope: 'org', id };
      };
      const profile = await admission();
      const member = await this.#credentialProfile(actor, profile);
      const saved = readProfileCredentials(this.ctx.storage.sql, actor.org, member, profile.id, profile.scope);
      const reference = saved.references.find((entry) => entry.alias === alias);
      if (
        !reference ||
        !reference.allowedOrigins.includes(origin) ||
        (profile.scope === 'org' && reference.owner !== 'org')
      )
        return refused;
      const vaultMember = reference.owner === 'member' ? member : undefined;
      const vault = this.#vaultOf(vaultMember);
      const incarnation = credentialIncarnation(this.ctx.storage.sql, vaultMember, reference.namespace, reference.key);
      const version = await credentialVersion(this.ctx.storage.sql, vaultMember, reference.namespace, reference.key);
      if (version !== reference.version) return refused;
      const record = await vault.get(reference.namespace, reference.key);
      if (
        !record ||
        record.revision !== reference.revision ||
        record.updatedAt !== reference.updatedAt ||
        typeof record.value !== 'string' ||
        !record.value
      )
        return refused;
      await this.#credentialProfile(actor, profile);
      const current = await admission();
      if (
        current.scope !== profile.scope ||
        current.id !== profile.id ||
        !credentialGrantCurrent(this.ctx.storage.sql, {
          org: actor.org,
          member,
          profile: profile.id,
          scope: profile.scope,
          revision: saved.revision,
          vaultMember,
          namespace: reference.namespace,
          key: reference.key,
          incarnation,
        })
      )
        return refused;
      return { value: record.value };
    } catch {
      return refused;
    }
  }

  async #orgVault(request: Request, forwarded: Request): Promise<Response> {
    // Non-hosted engines keep the existing account Vault contract.
    if (!this.env.PO_IDENTITY_ISSUER)
      return (await serveVaultSettings({ account: this.#vault }, forwarded)) ?? new Response(null, { status: 404 });
    const person = poSessionStarterFrom(poApiCallerFrom(request.headers));
    const issuer = this.env.PO_IDENTITY_ISSUER;
    const currentRoles = async () => {
      if (!person?.org || !sameIssuer(person.issuer, issuer)) return [];
      return (await this.memberRole(person.subject, person.org))?.split(',') ?? [];
    };
    const roles: string[] = await currentRoles().catch(() => []);
    const secret = new URL(forwarded.url).pathname === '/entries/secret';
    const isOwner = roles.includes('owner');
    if (secret && !isOwner) return new Response('forbidden', { status: 403 });
    if (!roles.some((part) => ['owner', 'admin', 'member'].includes(part)))
      return Response.json({ error: 'Not found' }, { status: 404 });
    return (
      (await serveVaultSettings(
        {
          account: secret
            ? this.#vaultOf(undefined, async () => (await currentRoles()).includes('owner'))
            : this.#vault,
          cloud: { owner: 'org', isOwner, canManage: roles.some((part) => ['owner', 'admin'].includes(part)) },
        },
        forwarded,
      )) ?? new Response(null, { status: 404 })
    );
  }

  async #memberVault(request: Request, url: URL): Promise<Response> {
    const issuer = this.env.PO_IDENTITY_ISSUER;
    const person = poSessionStarterFrom(poApiCallerFrom(request.headers));
    const role =
      issuer && person?.org && sameIssuer(person.issuer, issuer)
        ? await this.memberRole(person.subject, person.org).catch(() => undefined)
        : undefined;
    if (!person?.org || !role) return Response.json({ error: 'Not found' }, { status: 404 });
    // The org is part of the key, so an owner object shared between orgs keeps one person's orgs apart.
    const key = await this.memberStorageKey(person).catch(() => undefined);
    if (!key) return Response.json({ error: 'Not found' }, { status: 404 });
    const current = async () => (await this.memberStorageKey(person).catch(() => undefined)) === key;
    const device = this.#vaultOf(person.org + ':' + key, current);
    // po-vault's settings path for the list and writes; its move route stays the org page's.
    const forwarded = new Request(new URL(`/entries${url.search}`, url), request);
    const response =
      (await serveVaultSettings({ device, cloud: { owner: 'member', canManage: true } }, forwarded)) ??
      new Response(null, { status: 404 });
    return (await current()) ? response : Response.json({ error: 'Not found' }, { status: 404 });
  }

  #auditAuthority(caller?: AuditCaller): OpenAuditAuthority {
    if (caller?.org !== undefined || this.env.PO_CLOUD_MODE === 'signed-in') {
      throw new Error('Audit trail for signed-in sessions lives in the org.');
    }
    return (this.#auditTrail ??= openAuditAuthority({
      scheduleRetention: () => scheduleAuditRetention(this.ctx.storage),
      storage: this.ctx.storage,
      authorityId: this.#org ? `org:${this.#org}` : 'owner',
      isPurged: () => Boolean(this.ctx.storage.kv.get('owner-purge')),
      resolveWorkspace: (id) => this.calendarResolveWorkspace(id),
      resolveSession: (id) => this.calendarResolveSession(id),
    }));
  }

  #calendarAuthority(caller?: CalendarCaller): Promise<OpenCalendarAuthority> {
    // Signed-in sessions belong to their org's network object, never to this owner.
    if (caller?.org !== undefined || this.env.PO_CLOUD_MODE === 'signed-in')
      return Promise.reject(new Error('Calendar for signed-in sessions lives in the org.'));
    return (this.#calendar ??= openCalendarAuthority({
      storage: this.ctx.storage,
      arm: (at) => new DoDeadlines(this.ctx.storage).reconcile({ calendar: at ?? null }),
      armWorker: (at: number | undefined) =>
        new DoDeadlines(this.ctx.storage).reconcile({ 'calendar-worker': at ?? null }),
      armRetention: (at: number | undefined) => new DoDeadlines(this.ctx.storage).reconcile({ retention: at ?? null }),
      hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
      client: LOCAL_CALENDAR_CLIENT,
      ...(this.calendarCaller('', '').org
        ? {
            member: async (caller: import('@agimon-ai/po-core/packageApi').PoFederationCaller) =>
              caller.principal.issuer === this.env.PO_IDENTITY_ISSUER &&
              (await this.spaceMember(caller.principal.subject, caller.org)),
          }
        : {}),
      onError: (error) =>
        this.#logger.warn(`[po-owner] Calendar: ${error instanceof Error ? error.message : String(error)}`),
      directory: () => this.calendarDirectory(),
      resolveSession: (id) => this.calendarResolveSession(id),
      resolveWorkspace: (id) => this.calendarResolveWorkspace(id),
      createSession: (workspaceId, name, startedByOf, selection) =>
        this.calendarCreateSession(workspaceId, name, startedByOf, selection?.profile),
      caller: (workspaceId, sessionId) => this.calendarCaller(workspaceId, sessionId),
      session: (target) =>
        this.env.PO_SESSIONS.get(
          this.env.PO_SESSIONS.idFromName(this.calendarSessionName(target)),
        ) as unknown as CalendarSessionRpc,
    }).catch((error: unknown) => {
      this.#calendar = undefined;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }));
  }

  #ensurePlugins(): Promise<void> {
    return (this.#pluginSeed ??= (async () => {
      const platform = await this.#platformOf();
      const { homeDirectory } = platform;
      const env = (cwd: string) => platform.env(cwd);
      if (!(await this.ctx.storage.get('plugin-activation-v1'))) {
        await seedPluginPresets(env('/workspace'), homeDirectory, platform.path);
        await this.ctx.storage.put('plugin-activation-v1', true);
      }
    })().catch((error: unknown) => {
      this.#pluginSeed = undefined;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }));
  }

  /** Hosted owners also check reviewed installation history without reserving a provider. */
  protected async nativeFeedbackVisible(): Promise<boolean> {
    this.assertOrgOwner();
    return this.env.PO_NATIVE_FEEDBACK === 'on';
  }

  protected bundledSelectable(): boolean {
    return this.env.PO_BUNDLED_SELECTABLE === 'on';
  }

  protected cloudWebEnabled(): boolean {
    if (typeof __PO_PERSONAL__ !== 'undefined' && __PO_PERSONAL__) return false;
    return this.env.PO_CLOUD_WEB === 'on';
  }

  /** Binding-only snapshot. A session reads it once on boot, through its admitted owner's namespace. */
  async pluginAdmission(chat?: { workspaceId: string; sessionId: string }) {
    this.assertOrgOwner();
    // The engine's signed-in mode uses a shared owner. Shadow reads must not seed or migrate it.
    const network = this.env.PO_CLOUD_MODE === 'signed-in';
    if (!network) await this.#ensurePlugins();
    const platform = await this.#platformOf();
    const preset = chat && !network ? await this.chatPreset(chat) : undefined;
    return pluginAdmissionSnapshot(
      platform.env('/workspace'),
      platform.homeDirectory,
      platform.path,
      this.bundledSelectable(),
      network && this.env.PO_PRESET_POLICY_V2 !== 'on',
      preset,
    );
  }

  protected async chatPreset(chat: { workspaceId: string; sessionId: string }) {
    return this.ctx.storage.sql
      .exec<{ preset: string }>(
        'SELECT p.preset FROM owner_session_presets p JOIN owner_sessions_list s ON s.id=p.session WHERE s.workspace=? AND s.id=?',
        chat.workspaceId,
        chat.sessionId,
      )
      .toArray()[0]?.preset;
  }

  /** Host adapters can attach an opaque layer. No executable input enters the shared host. */
  protected async addHostPresetLayer(name: string, expectedHash: string, layer: string) {
    this.assertOrgOwner();
    await this.#ensurePlugins();
    const platform = await this.#platformOf();
    const result = await withSettingsWrite(() =>
      writePreset(
        platform.env('/workspace'),
        platform.homeDirectory,
        {},
        'add-layer',
        { scope: 'host', name, expectedHash, layer, definition: { packages: [] } },
        undefined,
        [],
        platform.path,
      ),
    );
    if (!('error' in result)) await this.#reloadSessionPlugins();
    return result;
  }

  protected async hostPresetLayers(target: string | { workspaceId: string; sessionId: string }) {
    this.assertOrgOwner();
    await this.#ensurePlugins();
    const platform = await this.#platformOf();
    const view = await readPresetsView(
      platform.env('/workspace'),
      platform.homeDirectory,
      {},
      undefined,
      platform.path,
    );
    const name = typeof target === 'string' ? target : ((await this.chatPreset(target)) ?? view.defaultPreset);
    const preset = view.presets.find((entry) => entry.name === name);
    return preset && { name, hash: view.hash, layers: preset.layers.map((entry) => entry.name) };
  }

  async inactivePlugins(): Promise<string[]> {
    this.assertOrgOwner();
    return (await this.pluginAdmission()).exclusions;
  }

  /** A wrapping host may supply verified text resources, never execution capabilities or filesystem authority. */
  protected hostedAgentResources(_starter?: PoSessionStarter): Promise<readonly HostedAgentResource[]> {
    this.assertOrgOwner();
    return Promise.resolve([]);
  }

  /** Binding-only: this owner supplies only its selected, verified agent resources to its own sessions. */
  async hostedAgentPlugins(starter?: PoSessionStarter) {
    this.assertOrgOwner();
    const platform = await this.#platformOf();
    const { homeDirectory } = platform;
    const env = (cwd: string) => platform.env(cwd);
    const resources = await this.hostedAgentResources(starter);
    return cloudAgentSnapshot(env('/workspace'), homeDirectory, platform.path, resources);
  }

  async hostedConfigText(): Promise<string | undefined> {
    this.assertOrgOwner();
    const platform = await this.#platformOf();
    const { homeDirectory } = platform;
    const env = (cwd: string) => platform.env(cwd);
    return readTextIfExists(env('/workspace'), `${homeDirectory}/.po/config.yaml`, BACKGROUND_CONTEXT);
  }

  async savedMcp() {
    this.assertOrgOwner();
    const platform = await this.#platformOf();
    const { homeDirectory } = platform;
    const env = (cwd: string) => platform.env(cwd);
    return readSavedMcpState(env('/workspace'), { homeDirectory, environment: {} }, platform.path);
  }

  async recordMetrics(entries: Parameters<LogMetricsService['record']>[0]): Promise<void> {
    this.assertOrgOwner();
    await (await this.#metricsStore()).record(entries);
  }

  async queryMetrics(params: Parameters<LogMetricsService['query']>[0]) {
    this.assertOrgOwner();
    return (await this.#metricsStore()).query(params);
  }

  async hostedVaultRequest(
    workspaceId: string,
    sessionId: string,
    operation: VaultAccountOperation,
    input: VaultAccountRequest,
  ) {
    this.assertOrgOwner();
    const assertActive = () => {
      if (
        !this.ctx.storage.sql
          .exec('SELECT 1 FROM owner_runtime_sessions WHERE workspace=? AND session=?', workspaceId, sessionId)
          .toArray().length
      )
        throw new Error('Unknown session');
    };
    assertActive();
    return vaultRequest(
      { ...this.#vaultContext(), assertActive, caller: JSON.stringify(['session', workspaceId, sessionId]) },
      operation,
      input,
    );
  }
  /** Binding-only, from this owner's sessions: each decides which workflow sets its starter may reach. */
  async workflowDefinitions(level: WorkflowLevel, ownerKey: string) {
    this.assertOrgOwner();
    return this.#workflows!.workflowDefinitions(level, ownerKey);
  }
  async workflowDefinition(level: WorkflowLevel, ownerKey: string, name: string) {
    this.assertOrgOwner();
    return this.#workflows!.workflowDefinition(level, ownerKey, name);
  }
  async putWorkflowDefinition(level: WorkflowLevel, ownerKey: string, name: string, text: string, onlyNew: boolean) {
    this.assertOrgOwner();
    return this.#workflows!.putWorkflowDefinition(level, ownerKey, name, text, onlyNew);
  }
  async deleteWorkflowDefinition(level: WorkflowLevel, ownerKey: string, name: string) {
    this.assertOrgOwner();
    return this.#workflows!.deleteWorkflowDefinition(level, ownerKey, name);
  }
  async renameWorkflowDefinition(level: WorkflowLevel, ownerKey: string, from: string, to: string, onlyNew: boolean) {
    this.assertOrgOwner();
    return this.#workflows!.renameWorkflowDefinition(level, ownerKey, from, to, onlyNew);
  }
  /** Binding-only: atomically reserves this session's container allowance for the owner (or org). */
  async ownerComputerReserve(sessionId: string, requestId: string, until: number) {
    this.assertOrgOwner();
    return this.ctx.storage.transactionSync(() =>
      reserveComputerUsage(this.ctx.storage.sql, sessionId, requestId, until),
    );
  }

  /** Binding-only, from this owner's sessions: charges today's seconds of one usage kind for the owner (or org). */
  async ownerUsageSeconds(kind: UsageKind, seconds: number) {
    this.assertOrgOwner();
    return chargeUsageSeconds(this.ctx.storage.sql, usageKind(kind), seconds);
  }
  /** Binding-only, from this owner's sessions: holds, refreshes or frees one session's open slot of one kind. */
  async ownerUsageOpen(kind: UsageKind, sessionId: string, open: boolean) {
    this.assertOrgOwner();
    return holdUsageSlot(this.ctx.storage.sql, usageKind(kind), sessionId, open);
  }

  /** What this owner's sessions used: today's metered seconds against their limits, and the artifacts stored. */
  async #usage(): Promise<HostUsageRow[]> {
    const seconds = (key: UsageKind, label: string): HostUsageRow => {
      const { used, limit } = chargeUsageSeconds(this.ctx.storage.sql, key, 0);
      return { key, label, used, limit, unit: 'seconds', detail: 'Today (UTC)' };
    };
    const usage = this.env.PO_ARTIFACTS ? await this.#orgStorage().usage() : undefined;
    return [
      seconds('browser', 'Remote browser'),
      seconds('computer', 'Container'),
      ...(usage
        ? [
            {
              key: 'artifacts',
              label: 'Artifacts',
              used: usage.bytes,
              unit: 'bytes' as const,
              detail: usage.initializing ? 'Indexing storage' : 'Stored now',
            },
          ]
        : []),
    ];
  }

  /** This owner's remote browser for the Browser settings page: today's seconds, open browsers and their limits. */
  async #browserStatus(): Promise<RemoteBrowserStatus> {
    const now = Date.now();
    const { used, limit } = chargeUsageSeconds(this.ctx.storage.sql, 'browser', 0, now);
    const { open, limit: openLimit } = openUsageSlots(this.ctx.storage.sql, 'browser', now);
    const day = 24 * 60 * 60_000;
    return {
      enabled: this.cloudWebEnabled() && this.env.BROWSER !== undefined,
      usedSeconds: used,
      limitSeconds: limit,
      open,
      openLimit,
      idleSeconds: IDLE_MS / 1000,
      resetsAt: new Date((Math.floor(now / day) + 1) * day).toISOString(),
    };
  }

  /** The org's vault, or with `member` that member's private one in the same object. */
  #vaultOf(member?: string, canCommit?: () => Promise<boolean>): Vault {
    return createAccountVault(
      (operation, input) =>
        vaultRequest({ ...this.#vaultContext(member), canCommit, caller: 'owner' }, operation, input),
      undefined,
      () => JSON.stringify([this.ctx.id.toString(), member]),
    );
  }

  #vaultContext(member?: string) {
    return {
      sql: this.ctx.storage.sql,
      secret: this.env.PO_VAULT_KEY,
      org: this.ctx.id.toString(),
      ...(member === undefined ? {} : { member }),
      assertActive: () => {},
    };
  }

  #metricsStore(): Promise<LogMetricsService> {
    if ((typeof __PO_PERSONAL__ !== 'undefined' && __PO_PERSONAL__) || this.env.PO_CLOUD_MODE === 'signed-in') {
      return (this.#metrics ??= Promise.resolve(createUnsupportedLogMetricsService()));
    }
    return (this.#metrics ??= this.#platformOf()
      .then(({ sqlite }) => sqlite.open('owner', BACKGROUND_CONTEXT))
      .then((database) => openLogMetricsStore(database)));
  }

  #globalHost(): Promise<HeadlessHub> {
    return (this.#host ??= (async () => {
      const onNotice = (message: string) => this.#logger.warn(`[po-owner] ${message}`);
      const platform = await this.#platformOf();
      const hub = createHeadlessHub({ manager: createHeadlessSessionManager(), platform, onNotice });
      try {
        const scope = await hub.sessionParentScope(undefined);
        await scope.bind(PROFILE_MEMORY_POLICY_CONTRACT, { enabled: this.profileMemoryEnabled() });
        await scope.bind(PO_VAULT_CONTRACT, this.#vault);
        const broker = createVaultBroker(this.#vault);
        await scope.bind(PO_VAULT_BROKER_CONTRACT, broker);
        scope.own(
          await providePluginVaults(
            scope.service(),
            broker,
            (message, error) => onNotice(`${message}: ${error instanceof Error ? error.message : String(error)}`),
            platform.hostCrypto,
          ),
        );
        // The engine's signed-in mode shares this owner between orgs; there each org keeps its own Calendar.
        if (this.env.PO_CLOUD_MODE !== 'signed-in')
          await scope.bind(CALENDAR_CLOUD_ROOT_SERVICE, (await this.#calendarAuthority()).root);
        if (typeof __PO_PERSONAL__ === 'undefined' || !__PO_PERSONAL__) {
          await scope.bind(PO_LOG_METRICS_CONTRACT, await this.#metricsStore());
          // Signed-in mode shares this owner across orgs; do not expose shared quota or artifact totals.
          if (this.env.PO_CLOUD_MODE !== 'signed-in') {
            await scope.bind(PO_LOG_HOST_USAGE_CONTRACT, { read: () => this.#usage() });
          }
        }
        await scope.bind(PO_BROWSE_REMOTE_CONTRACT, { read: () => this.#browserStatus() });
        await scope.bind(PO_SPACE_COORDINATOR_CONTRACT, createOwnerSpaceCoordinator(this));
        const sessions = this.spaceSessionDirectory();
        if (sessions) await scope.bind(PO_SPACE_SESSIONS_CONTRACT, sessions);
        // Shared for a caller the hosted gateway admitted and stamped with their org; a bearer owner has none.
        const issuer = this.env.PO_IDENTITY_ISSUER;
        const shared = issuer
          ? sharedSpaceProvider({
              layout: this.#layout,
              org: this.#org,
              issuer,
              isMember: (subject, org) => this.spaceMember(subject, org),
              // Signed-in Shared uses the org shelf route; hosted Shared aliases the host shelf.
              ...(this.env.PO_CLOUD_MODE === 'signed-in' ? {} : { root: hostArtifactRoot(artifactPath, {}, DO_HOME) }),
              coordinatorKeyForOrg: (resolvedOrg) =>
                physicalSpaceCoordinatorKey({
                  bucket: this.env.PO_ARTIFACTS,
                  prefix:
                    this.#layout === 'v2'
                      ? orgShelfPrefix(this.#org!)
                      : this.env.PO_CLOUD_MODE === 'signed-in'
                        ? `orgs/${resolvedOrg}/shelf/`
                        : `${this.ctx.id.toString()}/shelf/`,
                  objectId: this.ctx.id.toString(),
                  canonicalRoot: hostArtifactRoot(artifactPath, {}, DO_HOME),
                }),
            })
          : undefined;
        if (shared) scope.follow(PO_SPACE_CONTRACT, (space) => space.registerProvider(shared));
        // Template sets follow the same membership: the caller's org's while they belong to it, and their own.
        if (this.env.PO_ARTIFACTS)
          await scope.bind(SCAFFOLD_TENANCY_CONTRACT, scaffoldTenancy(shared, { issuer, layout: this.#layout }));
        await scope.bind(
          PO_SCAFFOLD_AUTHORITY_CONTRACT,
          this.#layout === 'v2'
            ? withAccountScaffolds(this.#scaffoldAuthority, (key) => this.#accountAuthority(key))
            : this.#scaffoldAuthority,
        );
        // Agent profiles: the caller's org's and their own private ones, in this object's storage. No profile memory.
        if (issuer) {
          const lifetime = new AbortController();
          scope.own(() => lifetime.abort());
          await scope.bind(
            PROFILE_TENANCY_CONTRACT,
            createTenantProfiles(
              profileTenancy(
                issuer,
                (subject, org) => this.memberRole(subject, org),
                (person) => this.memberStorageKey(person),
                this.#layout,
              ),
              {
                path: platform.path!,
                fs: platform.env('/workspace'),
                signal: lifetime.signal,
                invocation: { runExit: Effect.runPromiseExit },
                sessions: async (actor, profile, signal) => {
                  const sessions = await this.profileSessions(actor, profile);
                  signal.throwIfAborted();
                  if (!sessions.some((session) => session.bot && session.workspaceId)) return sessions;
                  const readWake = await this.profileWakeReader(actor);
                  return Promise.all(
                    sessions.map(async (session) => {
                      signal.throwIfAborted();
                      if (!session.bot || !session.workspaceId) return session;
                      const nextCheckInAt = await readWake(session.workspaceId, session.sessionId);
                      signal.throwIfAborted();
                      return { ...session, ...(nextCheckInAt === undefined ? {} : { nextCheckInAt }) };
                    }),
                  );
                },
                orgSessionExists: (org, workspaceId, sessionId) =>
                  this.orgProfileSessionExists(org, workspaceId, sessionId),
                orgProfileForSession: (org, workspaceId, sessionId) =>
                  this.admittedOrgProfile(org, workspaceId, sessionId),
              },
            ),
          );
        }
        await loadPackageResources(this.env.ASSETS);
        await hub.serveScope(
          { scope: 'host', homeDirectory: platform.homeDirectory, environment: {}, onNotice },
          await loadEdgePackages('owner', onNotice),
        );
        return hub;
      } catch (error) {
        await hub.close();
        this.#host = undefined;
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    })());
  }

  async listCloudLaunchProfiles(actor: PoSessionStarter) {
    this.assertOrgOwner();
    const scope = await (await this.#globalHost()).sessionParentScope(undefined);
    const authority = scope.resolve(PROFILE_TENANCY_CONTRACT);
    if (!authority) throw new Error('Session profile selection is unavailable.');
    const catalog = await authority.launchCatalog(actor);
    // What a launch with nothing chosen resolves to. An unavailable default leaves the picker on "Workspace default";
    // creating the session still reports why.
    const fallback = await authority.resolveLaunch(actor).catch(() => undefined);
    // The actor's own private profiles keep their bare name, the form admitCloudProfileSelection reads as private.
    return catalog.map(({ ref, identity }) => ({
      name: ref.scope === 'org' ? `org:${ref.id}` : ref.id,
      sourceId: 'files' as const,
      ...(identity && { identity: { name: identity.name, icon: identity.icon } }),
      ...(ref.scope === 'member' ? { private: true as const } : {}),
      ...(fallback?.scope === ref.scope && fallback.id === ref.id ? { isDefault: true as const } : {}),
    }));
  }

  /** Cloud shared names are `org:id`; a bare member name needs the session's own private-persona admission. */
  async admitCloudProfileSelection(
    actor: PoSessionStarter,
    workspaceId: string,
    sessionId: string,
    profile: string,
  ): Promise<boolean> {
    this.assertOrgOwner();
    if (profile.startsWith('org:')) return true;
    const result = await this.readMemberProfile(actor, workspaceId, sessionId);
    return 'persona' in result && result.persona.ref.id === profile;
  }

  /** The hosted composition resolves with the verified member's current tenancy and saved defaults. */
  async resolveCloudSessionProfile(
    actor: PoSessionStarter,
    explicit?: TenantProfileRef | null,
  ): Promise<{ profile: TenantProfileRef | null; version?: number } | { status: 409 | 503; error: string }> {
    this.assertOrgOwner();
    try {
      const scope = await (await this.#globalHost()).sessionParentScope(undefined);
      const authority = scope.resolve(PROFILE_TENANCY_CONTRACT);
      if (authority) return await authority.previewLaunch(actor, explicit);
    } catch (error) {
      if (
        error instanceof Error &&
        /^Profile '[a-z0-9][a-z0-9-]{0,39}' is not available for this session\.$/u.test(error.message)
      )
        return { status: 409, error: error.message };
    }
    return { status: 503, error: 'Session profile selection is unavailable.' };
  }

  protected async profileWakeReader(_actor: PoSessionStarter) {
    this.assertOrgOwner();
    const sessions = this.env.PO_SESSIONS;
    return (workspaceId: string, sessionId: string) =>
      sessions.get(sessions.idFromName(workspaceId + '/' + sessionId)).recordedAssistantWake();
  }

  /** The hosted directory wrapper supplies only sessions this verified caller may see. */
  protected async profileSessions(
    _actor: PoSessionStarter,
    _profile: TenantProfileRef,
  ): Promise<readonly { sessionId: string; workspaceId?: string; bot: boolean }[]> {
    this.assertOrgOwner();
    return [];
  }

  /** Only the hosted directory wrapper can supply an admitted org selection. */
  protected async admittedOrgProfile(
    _org: string,
    _workspaceId: string,
    _sessionId: string,
  ): Promise<string | undefined> {
    this.assertOrgOwner();
    return undefined;
  }

  /** Only the hosted directory wrapper can name a private-profile session and the member who started it. */
  protected async admittedMemberProfile(
    _org: string,
    _workspaceId: string,
    _sessionId: string,
  ): Promise<{ id: string; startedBy: string; starterIncarnation?: number } | undefined> {
    this.assertOrgOwner();
    return undefined;
  }

  /** Binding-only: a private persona reaches its session's recorded starter and nobody else, admins included. */
  async readMemberProfile(
    actor: PoSessionStarter,
    workspaceId: string,
    sessionId: string,
  ): Promise<{ persona: MemberProfilePersona } | { error: string }> {
    this.assertOrgOwner();
    const refused = { error: 'Private profile admission refused.' };
    if (!actor?.org || !actor.issuer || !actor.subject || !workspaceId || !sessionId) return refused;
    try {
      const admitted = await this.admittedMemberProfile(actor.org, workspaceId, sessionId);
      if (admitted?.startedBy !== actor.subject || admitted.starterIncarnation !== actor.incarnation) return refused;
      const scope = await (await this.#globalHost()).sessionParentScope(undefined);
      const authority = scope.resolve(PROFILE_TENANCY_CONTRACT);
      if (!authority) return refused;
      const persona = await authority.readMember(actor, admitted.id);
      // The row could have been removed while the persona was read.
      const current = await this.admittedMemberProfile(actor.org, workspaceId, sessionId);
      if (
        current?.id !== admitted.id ||
        current.startedBy !== actor.subject ||
        current.starterIncarnation !== actor.incarnation
      )
        return refused;
      await this.memberStorageKey(actor);
      return { persona };
    } catch {
      // An unavailable authority must never fall back to another profile or disclose storage details.
      return refused;
    }
  }

  /** No directory in this composition can certify that a pinned session is gone. */
  protected async orgProfileSessionExists(_org: string, _workspaceId: string, _sessionId: string): Promise<boolean> {
    this.assertOrgOwner();
    return true;
  }
  /** Binding-only: the caller supplies the verified actor, never takes identity from the directory's creator. */
  async pinOrgProfile(
    actor: PoSessionStarter,
    workspaceId: string,
    sessionId: string,
    action?: OrgProfilePinAction,
  ): Promise<{ pin: OrgProfilePin } | { error: string }> {
    this.assertOrgOwner();
    const refused = { error: 'Organization profile admission refused.' };
    if (
      typeof actor?.org !== 'string' ||
      !actor.org ||
      typeof actor.issuer !== 'string' ||
      !actor.issuer ||
      typeof actor.subject !== 'string' ||
      !actor.subject ||
      typeof workspaceId !== 'string' ||
      !workspaceId ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      (action !== undefined &&
        action !== 'read' &&
        (typeof action !== 'object' ||
          action === null ||
          Object.keys(action).length !== 1 ||
          ('refreshFrom' in action
            ? !Number.isSafeInteger(action.refreshFrom) || action.refreshFrom < 1
            : !action.inheritFrom ||
              typeof action.inheritFrom.workspaceId !== 'string' ||
              !action.inheritFrom.workspaceId ||
              typeof action.inheritFrom.sessionId !== 'string' ||
              !action.inheritFrom.sessionId ||
              !Number.isSafeInteger(action.inheritFrom.version) ||
              action.inheritFrom.version < 1)))
    )
      return refused;
    let profile: string | undefined;
    try {
      profile = await this.admittedOrgProfile(actor.org, workspaceId, sessionId);
      if (!profile) return refused;
      const scope = await (await this.#globalHost()).sessionParentScope(undefined);
      const authority = scope.resolve(PROFILE_TENANCY_CONTRACT);
      if (authority) return { pin: await authority.pinOrg(actor, workspaceId, sessionId, profile, action) };
    } catch {
      // An unavailable authority must never fall back to a different profile or disclose storage details.
    }
    return profile ? { error: `Organization profile '${profile}' is not available for this session.` } : refused;
  }
  /**
   * An idle session restarts at once with the owner's current plugins; a busy one after its turn ends. The change is
   * already saved, so a failed reload is only logged: that session reads the new set on its next boot. A session that
   * is not open leaves the list, and registers again when it boots.
   */
  async #reloadSessionPlugins(requireApplied = false): Promise<boolean> {
    const generation = ++this.#pluginReloadGeneration;
    const sessions = this.ctx.storage.sql
      .exec<{ workspace: string; session: string }>('SELECT workspace, session FROM owner_runtime_sessions')
      .toArray();
    const successful = await reloadPluginSessions(sessions, async ({ workspace, session }) => {
      const active = await this.#runtimeSession(workspace, session).reloadRuntimePlugins(requireApplied);
      if (!active)
        this.ctx.storage.sql.exec(
          'DELETE FROM owner_runtime_sessions WHERE workspace=? AND session=?',
          workspace,
          session,
        );
    });
    if (!successful) this.#logger.warn('[po-owner] Not all sessions accepted the plugin reload.');
    return shouldAcknowledgePluginReload(successful, generation, this.#pluginReloadGeneration);
  }

  #runtimeSession(workspace: string, session: string) {
    const name = this.calendarSessionName(this.calendarCaller(workspace, session));
    return this.env.PO_SESSIONS.get(this.env.PO_SESSIONS.idFromName(name));
  }
  async #notifySettingsChanged(): Promise<void> {
    const sessions = this.ctx.storage.sql
      .exec<{ workspace: string; session: string }>('SELECT workspace, session FROM owner_runtime_sessions')
      .toArray();
    await Promise.all(
      sessions.map(({ workspace, session }) => this.#runtimeSession(workspace, session).hostSettingsChanged()),
    );
  }

  /** Binding-only. Session identity is checked independently of the search payload. */
  async codexWebSearch(workspaceId: string, sessionId: string, body: string, requestId?: string) {
    this.assertOrgOwner();
    if (!this.#searchPolicy?.admittedProfile || !this.getSession(workspaceId, sessionId))
      return 'capability_unavailable' as const;
    return this.#codexRequests.run(workspaceId, sessionId, requestId, async (signal) => {
      const entry = await this.#providerOwner();
      const result = await ownerWebSearch(
        sessionId,
        body,
        entry.store.credentials,
        entry.searchAuthority?.(workspaceId, sessionId),
        signal,
      );
      if (!this.getSession(workspaceId, sessionId)) return 'capability_unavailable' as const;
      return result;
    });
  }

  async imageSessionAllowed(workspaceId: string, sessionId: string) {
    this.assertOrgOwner();
    if (!this.#searchPolicy?.images || !this.getSession(workspaceId, sessionId)) return false;
    const entry = await this.#providerOwner();
    return (
      (await entry.imageAuthority?.(workspaceId, sessionId).admitted()) === true &&
      !!this.getSession(workspaceId, sessionId)
    );
  }

  /** Binding-only image request. The owner rechecks its independent image grant. */
  async codexGenerateImage(
    workspaceId: string,
    sessionId: string,
    request: CloudImageRequest,
    maxBytes: number,
    requestId?: string,
  ) {
    this.assertOrgOwner();
    if (!this.#searchPolicy?.images || !this.getSession(workspaceId, sessionId))
      return 'capability_unavailable' as const;
    return this.#codexRequests.run(workspaceId, sessionId, requestId, async (signal) => {
      const entry = await this.#providerOwner();
      const result = await ownerGenerateImage(
        request,
        maxBytes,
        entry.store.credentials,
        entry.imageAuthority?.(workspaceId, sessionId),
        signal,
      );
      if (!this.getSession(workspaceId, sessionId)) return 'capability_unavailable' as const;
      return result;
    });
  }

  cancelCodexRequest(workspaceId: string, sessionId: string, requestId: string) {
    this.assertOrgOwner();
    if (!this.getSession(workspaceId, sessionId)) return;
    this.#codexRequests.cancel(workspaceId, sessionId, requestId);
  }

  /** Session RPC: provider auth for one request. The session uses it once and never stores it. */
  async providerResolveAuth(provider: string) {
    this.assertOrgOwner();
    return (await this.#providerOwner()).owner.service.resolveAuth(provider);
  }

  /** Session RPC: the provider snapshot, which holds no secret. */
  async providerSnapshot(sinceVersion?: number) {
    this.assertOrgOwner();
    return (await this.#providerOwner()).owner.service.snapshot(sinceVersion);
  }

  /** Session RPC: re-reads provider auth and, when allowed, dynamic model catalogs. */
  async providerRefresh(allowNetwork?: boolean) {
    this.assertOrgOwner();
    return (await this.#providerOwner()).owner.service.refresh(
      allowNetwork === undefined ? undefined : { allowNetwork },
    );
  }

  /** The Worker's credential owner (scope `owner`), built once per object life. */
  #providerOwner(): Promise<ProviderOwnerEntry> {
    this.#providers ??= (async () => {
      await loadPackageResources(this.env.ASSETS);
      const entry = openProviderOwner(
        this.ctx.storage.sql,
        'owner',
        this.env.PO_ORG_KEY_WRAP,
        'po-owner',
        this.#searchPolicy && {
          policy: this.#searchPolicy,
          member: (workspaceId, sessionId) =>
            this.getSession(workspaceId, sessionId) ? { issuer: 'owner', subject: 'owner' } : undefined,
        },
        this.#logger,
      );
      await this.#importEnvKey(entry);
      return entry;
    })().catch((error: unknown) => {
      this.#providers = undefined;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    });
    return this.#providers;
  }

  /**
   * One-time move of the `PO_PROVIDER_API_KEY` secret from before provider settings, only while nothing is
   * stored. After that the secret is never read, so the operator should delete it.
   */
  async #importEnvKey(entry: ProviderOwnerEntry): Promise<void> {
    const apiKey = this.env.PO_PROVIDER_API_KEY;
    if (!apiKey) return;
    const sql = this.ctx.storage.sql;
    if (sql.exec('SELECT id FROM owner_provider_import').toArray().length === 0) {
      const empty = (await entry.store.credentials.list()).length === 0;
      if (empty && !(await importProviderKey(entry, this.env, apiKey))) {
        this.#logger.warn(
          '[po-owner] PO_PROVIDER_API_KEY was not imported: PO_DEFAULT_PROVIDER, PO_DEFAULT_MODEL and PO_PROVIDER_BASE_URL name no usable provider.',
        );
        return;
      }
      sql.exec('INSERT OR IGNORE INTO owner_provider_import (id) VALUES (1)');
      if (empty) {
        this.#logger.warn(
          '[po-owner] Moved PO_PROVIDER_API_KEY into sealed storage. Delete that secret from the Worker.',
        );
        return;
      }
    }
    this.#logger.warn(
      '[po-owner] PO_PROVIDER_API_KEY is ignored; providers are set in Settings → Providers. Delete that secret.',
    );
  }

  #purge(workspaceId: string, sessionId: string): Promise<void> {
    return this.env.PO_SESSIONS.get(this.env.PO_SESSIONS.idFromName(`${workspaceId}/${sessionId}`)).purgeOwnerSession(
      workspaceId,
      sessionId,
      this.env.PO_ARTIFACTS ? undefined : 'local',
    );
  }

  protected now(): number {
    this.assertOrgOwner();
    return Date.now();
  }
}

declare const __PO_PERSONAL__: boolean;
