import {
  DURABLE_OBJECT_SQLITE_DB_CAPABILITIES,
  fromSqliteDatabase,
  sanitizePluginDbPrefix,
} from '@agimon-ai/po-contract/db';
import {
  GLOBAL_SETTINGS_READ_OPERATION,
  type FederationEnvelope,
  type FederationGrant,
  type FederationProviderConsent,
} from '@agimon-ai/po-core';
import { createClientDeviceRegistry } from '@agimon-ai/po-core/clientDevices';
import {
  normalizeClientDeviceName,
  poClientMetadataFrom,
  PO_CLIENT_METADATA_HEADER,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import { COORDINATOR_SESSION_PROVENANCE, type PoHubSessionExecutionState } from '@agimon-ai/po-core/hubChannel';
import {
  parsePoSessionStarter,
  type PoFederationCaller,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_HEADERS,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '@agimon-ai/po-core/packageApi';
import type { AuditHistoryPage, AuditStoreMutation, AuditStoreQuery } from '@agimon-ai/po-core/serverPlugin';
import {
  createNetworkRouter,
  createConfigurationService,
  verifiedGenesis,
  committedVoters,
  committedEpoch,
  configurationValidators,
  isVoterAuthorization,
  voterChangeFields,
  quorum,
  type ConfigurationService,
  type ConfigurationOperations,
  effectiveProviders,
  consentCandidates,
  validateConsentGrants,
  forwardRelayTraffic,
  grantVote,
  verifyHostProof,
  type NetworkOperations,
} from '@agimon-ai/po-mesh';
import {
  canSessionsCommunicate,
  assertCoordinatorBrief,
  assertCoordinatorStartScope,
  assertCoordinatorStartBudget,
  COORDINATOR_START_WINDOW_MS,
  workspaceSlug,
} from '@agimon-ai/po-session';
import {
  createAccountVault,
  isVaultAccountOperation,
  isVaultMemberOperation,
  serveVaultSettings,
  type VaultAccountOperation,
  type VaultAccountRequest,
  type VaultMemberOperation,
} from '@agimon-ai/po-vault';
import { FEDERATION_FRESHNESS, attestationBytes, federationEnvelopeFields } from '@agimon-ai/po-web-security';
import {
  federationDigest,
  verifyEnvelope,
  verifyDeviceSignature,
  type FederationCaller,
  type FederationIssuerPin,
} from '@agimon-ai/po-web-security/deviceProof';
import { outboundHostRefusal } from '@agimon-ai/po-web-security/outboundHost';
import { DurableObject } from 'cloudflare:workers';
import { Effect, Semaphore } from 'effect';
import { spacePersonKey } from 'virtual:po-worker-bindings';

import type { CalendarCloudRequest, PoMcpRemoteServer } from '../../workerBindings';
import { createCloudCalendarClient } from './calendarFederation';
import { CloudCapabilities } from './capabilities';
import {
  openAuditAuthority,
  purgeAuditTrailTables,
  scheduleAuditRetention,
  type AuditCaller,
  type OpenAuditAuthority,
} from './cloudAuditTrail';
import {
  openCalendarAuthority,
  type CalendarCaller,
  type CalendarSessionRpc,
  type OpenCalendarAuthority,
} from './cloudCalendar';
import { verifyAndRouteChat } from './cloudChat';
import { OwnerCodexRequests, ownerGenerateImage, ownerWebSearch, type CloudImageRequest } from './cloudCodexBackend';
import { cloudDirectory, directoryGrant } from './cloudDirectory';
import {
  cloudExecutionGrant,
  cloudExecutionJournal,
  cloudExecutionRecorded,
  cloudExecutionCapacity,
  cloudExecutionStart,
  type CloudExecutionContext,
} from './cloudExecution';
import { cloudExecutionTransport, EXECUTION_PACKAGE, type CloudExecutionSource } from './cloudExecutionTransport';
import { cloudProof, cloudRoute, identityStub, mcpBlockedHosts, type CloudRoute } from './cloudRouting';
import { DoDeadlines } from './doDeadlines';
import { DurableObjectDatabase } from './durableObjectDatabase';
import { createEdgeLogger } from './edgeLogger';
import { edgeEvent, edgeSocketCallback } from './eventTelemetry';
import { createDoFederationReplayStore, verifyCloudFederationRequest } from './federation';
import { CloudNetworkStorage, CLOUD_ELECTION_TIMING, isLease, isProposal } from './network';
import { createCloudRelay, createCloudFederationTransport } from './networkRelay';
import { orgShelfController, orgStorageApply } from './orgShelf';
import { workerHostCrypto, workerWebSecurityCrypto } from './platform';
import { SESSION_ID_HEADER, SESSION_STARTER_HEADER, type PoWorkerEnv } from './poSessionObject';
import { isPrivateRelaySocket, PrivateRelayBroker, privateRelayRoute } from './privateRelay';
import { importProviderKey, openProviderOwner, type OwnerSearchPolicy, type ProviderOwnerEntry } from './providerOwner';
import { purgePrefixesFor, r2Id } from './r2Keys';
import { openSecret, purgeSealedCredentials, sealSecret } from './sealedCredentialStore';
import {
  createSessionAttentionTable,
  sessionAttentionFields,
  writeSessionAttention,
  type SessionAttention,
} from './sessionAttention';
import { storageAuthority } from './storageAuthority';
import type { StorageChange } from './storageLedger';
import { StoragePurge, type PurgeResult } from './storagePurge';
import {
  chargeUsageSeconds,
  clearUsage,
  createUsageTables,
  holdUsageSlot,
  reserveComputerUsage,
  usageKind,
  type UsageKind,
  type UsageSlot,
  type UsageTotal,
} from './usageQuota';
import { createVaultTable, purgeVault, vaultRequest, type VaultStoreContext } from './vaultStore';

interface RelayAttachment {
  v: 1;
  networkId: string;
  hostId: string;
  publicKey: string;
  epoch: number;
  challenge: string;
  expiresAt: number;
  admitted: boolean;
  attempted?: boolean;
}

function relayAttachment(socket: WebSocket): RelayAttachment | null {
  const value = socket.deserializeAttachment() as RelayAttachment | null;
  if (
    value?.v !== 1 ||
    typeof value.networkId !== 'string' ||
    !value.networkId ||
    typeof value.hostId !== 'string' ||
    !value.hostId ||
    value.hostId.length > 128 ||
    typeof value.publicKey !== 'string' ||
    !value.publicKey ||
    !Number.isSafeInteger(value.epoch) ||
    !Number.isSafeInteger(value.expiresAt) ||
    typeof value.admitted !== 'boolean' ||
    typeof value.challenge !== 'string' ||
    (value.attempted !== undefined && value.attempted !== true) ||
    (value.admitted ? value.challenge !== '' || !value.attempted : !/^[a-f0-9]{64}$/.test(value.challenge))
  )
    return null;
  return value;
}

const ROLE_RETENTION_MS = 30 * 24 * 60 * 60_000;
const encoder = new TextEncoder();
/** The stock providers settings routes, served here from the org's credential owner. */
const PROVIDER_ROUTES = '/api/plugins/po';
const NETWORK_ATTENTION_TABLE = 'cloud_session_attention';
const SESSION_SUMMARY_SQL = `SELECT s.id,s.name,s.created,r.session AS coordinator,h.session AS assistant,a.approvals,a.awaiting
  FROM cloud_sessions s LEFT JOIN cloud_coordinator_roles r ON r.session=s.id
  LEFT JOIN cloud_assistant_roles h ON h.session=s.id
  LEFT JOIN ${NETWORK_ATTENTION_TABLE} a ON a.session=s.id WHERE s.workspace=?`;
/** The Vault settings routes, served here from the org vault. */
const VAULT_ROUTES = '/api/plugins/vault';
/** The Calendar page's routes, served here from the org's Calendar. */
const CALENDAR_ROUTES = '/api/plugins/calendar';
/** Calendar's tables in this object, cleared with the org. */
const CALENDAR_TABLES = [
  'calendar_events',
  'calendar_occurrences',
  'calendar_outbox',
  'calendar_presence',
  'calendar_queue_requests',
  'calendar_queue_reservations',
  'calendar_profile_grants',
  'calendar_notices',
  'calendar_index_state',
  'calendar_actionable_deadlines',
  'calendar_event_lanes',
  'calendar_pending_jobs',
  'calendar_pending_wakes',
  'calendar_history_dirty',
  'calendar_lane_worker_scopes',
  'po_federation_work',
];
/** A host's vault request: one value of at most 64 KiB plus its names. Larger bodies are refused unread. */
const MAX_VAULT_BODY = 256 * 1024;
/** Abuse ceilings. Sessions stay unlimited in total; only their creation rate is bounded. */
const SESSION_CREATES_PER_HOUR = 100;
const MAX_WORKSPACES = 100;
/** Sign-out reaches a cookie caller within this window. Org membership is never cached. */
const SESSION_CACHE_MS = 30_000;
/** URL MCP servers per org. More is refused with 429. */
const MAX_MCP_SERVERS = 10;
const MCP_SERVER_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
/** Headers the transport owns. A stored credential header may not override them. */
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'content-type',
  'accept',
]);

/** Org-owned directory and encrypted credentials. Only verified callers reach REST dispatch. */
export class PoNetworkObject extends DurableObject<PoWorkerEnv> {
  protected crossPersonChatEnabled(): boolean {
    return this.env.PO_MESH_CROSS_PERSON_CHAT === 'on';
  }

  #clientDevices = createClientDeviceRegistry({
    load: async () => (await this.ctx.storage.get('client-devices')) ?? [],
    save: async (records) => {
      await this.ctx.storage.put('client-devices', records);
    },
  });
  async observeClientDevice(input: { orgId: string; metadata: PoClientMetadata }) {
    if (this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(input.orgId).toString())
      throw new Error('Wrong tenant');
    this.#assertActive();
    const record = await this.#clientDevices.observe(input.metadata);
    return record;
  }
  #networkStorageAuthority?: ReturnType<typeof storageAuthority>;

  /** The public signed-in network owns its v1 org prefix. Hosted org RPC goes to the adopted owner. */
  #orgStorage(org: string) {
    this.#clientDeviceTenant(r2Id(org));
    const bucket = this.env.PO_ARTIFACTS;
    if (this.#purged() || !bucket || this.env.PO_CLOUD_MODE !== 'signed-in') throw new Error('Storage unavailable');
    const storage = this.ctx.storage;
    if (!storage.kv.get('storage-org')) storage.kv.put('storage-org', org);
    const base = 'orgs/' + org + '/';
    const scaffolds = 'scaffolds/orgs/' + org + '/';
    const authority = (this.#networkStorageAuthority ??= storageAuthority(
      storage,
      new StoragePurge(storage, `org:${org}`).guard('PO_ARTIFACTS', bucket),
      `org:${org}`,
    ));
    return {
      authority,
      shelf: orgShelfController(authority, [base + 'shelf/', scaffolds]),
      sessions: base + 'sessions/',
    };
  }

  async orgShelfPut(
    org: string,
    key: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    options?: R2PutOptions,
    peer?: string,
  ) {
    return this.#orgStorage(org).shelf.put(key, body, size, options, peer);
  }

  async orgShelfDelete(org: string, key: string, version?: string, peer?: string) {
    return this.#orgStorage(org).shelf.delete(key, version, peer);
  }

  async orgShelfHidden(org: string, key: string) {
    return this.#orgStorage(org).shelf.hidden(key);
  }

  async orgStorageApply(org: string, writer: string, sequence: number, changes: readonly StorageChange[]) {
    const { authority, sessions } = this.#orgStorage(org);
    return orgStorageApply(authority, sessions, writer, sequence, changes);
  }

  #clientDeviceTenant(orgId: string): void {
    if (this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(orgId).toString()) throw new Error('Wrong tenant');
    this.#assertActive();
  }
  async listClientDevices(orgId: string) {
    this.#clientDeviceTenant(orgId);
    return this.#clientDevices.list();
  }
  async getClientDevice(orgId: string, deviceId: string) {
    this.#clientDeviceTenant(orgId);
    return this.#clientDevices.get(deviceId);
  }
  async renameClientDevice(orgId: string, deviceId: string, name: unknown) {
    this.#clientDeviceTenant(orgId);
    return this.#clientDevices.rename(deviceId, name);
  }
  async flushClientDevices(orgId: string) {
    this.#clientDeviceTenant(orgId);
    return this.#clientDevices.flush();
  }
  #network: CloudNetworkStorage;
  #capabilities: CloudCapabilities;
  #configuration?: ConfigurationService;
  #anchorConflict = false;
  #rosterLane = Semaphore.makeUnsafe(1);
  #rosterRead: { networkId: string; at: number; epoch: number } | undefined;
  #sessionSubjects = new Map<string, { subject: string; expiresAt: number }>();
  #providers?: Promise<ProviderOwnerEntry>;
  #coordinatorLane = Semaphore.makeUnsafe(1);
  #calendar?: Promise<OpenCalendarAuthority>;
  #auditTrail?: OpenAuditAuthority;
  #calendarApi?: Promise<{ fetch(request: Request): Response | Promise<Response> }>;
  #privateRelay?: PrivateRelayBroker;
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
    this.#network = new CloudNetworkStorage(ctx.storage);
    this.#capabilities = new CloudCapabilities(
      this.#network,
      ctx.storage,
      env.PO_CLOUD_HOST_ID ?? 'po-cloud',
      env.PO_MESH_SAME_OWNER_EXECUTION === 'on',
      env.PO_MESH_CALLER_FILTERED_DISCOVERY === 'on',
    );
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS cloud_tombstone (id INTEGER PRIMARY KEY CHECK(id=1))');
    // Legacy tombstones fence access but do not prove that physical deletion finished.
    if (
      !ctx.storage.sql
        .exec('PRAGMA table_info(cloud_tombstone)')
        .toArray()
        .some(({ name }) => name === 'state')
    ) {
      ctx.storage.sql.exec(
        "ALTER TABLE cloud_tombstone ADD COLUMN state TEXT NOT NULL DEFAULT 'tombstoned-purging' " +
          "CHECK(state IN ('tombstoned-purging','tombstoned-complete'))",
      );
    }
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_workspaces (id TEXT PRIMARY KEY, org TEXT NOT NULL, name TEXT NOT NULL)',
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, created TEXT NOT NULL)',
    );
    // Separate additive tables leave old session directories readable without a destructive migration.
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_coordinator_roles (session TEXT PRIMARY KEY, workspace TEXT NOT NULL UNIQUE)',
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_assistant_roles (session TEXT PRIMARY KEY, epoch TEXT NOT NULL)',
    );
    // Who started each session, written once when the person creates it; the session's Space moves are theirs.
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_session_starters (session TEXT PRIMARY KEY, starter TEXT NOT NULL)',
    );
    // The owning session Calendar placed each session for; the two may message, nothing more.
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_session_launches (session TEXT PRIMARY KEY, owner TEXT NOT NULL)',
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_coordinator_home (id INTEGER PRIMARY KEY CHECK(id=1), workspace TEXT NOT NULL)',
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_role_transitions (id TEXT PRIMARY KEY, active INTEGER NOT NULL)',
    );
    const sql = ctx.storage.sql;
    sql.exec('CREATE INDEX IF NOT EXISTS cloud_sessions_workspace ON cloud_sessions(workspace, created)');
    sql.exec('CREATE INDEX IF NOT EXISTS cloud_sessions_created ON cloud_sessions(created)');
    sql.exec('CREATE INDEX IF NOT EXISTS cloud_session_launches_owner ON cloud_session_launches(owner)');
    sql.exec('CREATE INDEX IF NOT EXISTS cloud_workspaces_org ON cloud_workspaces(org, id)');
    if (
      !sql
        .exec('PRAGMA table_info(cloud_role_transitions)')
        .toArray()
        .some(({ name }) => name === 'updated_at')
    )
      sql.exec('ALTER TABLE cloud_role_transitions ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
    sql.exec(
      'CREATE INDEX IF NOT EXISTS cloud_role_transitions_active_time ON cloud_role_transitions(active, updated_at)',
    );
    sql.exec(
      'UPDATE cloud_role_transitions SET active=0, updated_at=? WHERE active=1 OR (active=0 AND updated_at=0)',
      Date.now(),
    );
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_coordinator_starts (session TEXT NOT NULL, started INTEGER NOT NULL)',
    );
    // Header names stay readable for listing; header values are sealed like the provider key.
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS cloud_mcp_servers (name TEXT PRIMARY KEY, url TEXT NOT NULL, header_names TEXT NOT NULL, wrapped TEXT NOT NULL, sealed TEXT NOT NULL)',
    );
    createUsageTables(ctx.storage.sql);
    createSessionAttentionTable(ctx.storage.sql, NETWORK_ATTENTION_TABLE);
    // The org vault: names readable, values sealed under PO_VAULT_KEY with one data key per row.
    createVaultTable(ctx.storage.sql);
  }

  /** Election clock is separate from issuer proof freshness and advisory publication. */
  protected electionNow(): number {
    return Date.now();
  }

  /** Trusted binding RPC from the identity outbox, idempotent across commit/ack crashes. */
  async materializeWorkspace(payload: {
    orgId: string;
    workspaceId: string;
    name?: string;
    coordinatorHome?: boolean;
    starter?: { issuer: string; subject: string; org: string; incarnation: number };
  }): Promise<void> {
    if (this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(payload.orgId).toString())
      throw new Error('Wrong tenant');
    if (this.#purged()) return;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO cloud_workspaces (id,org,name) VALUES (?,?,?)',
        payload.workspaceId,
        payload.orgId,
        payload.name ?? payload.workspaceId,
      );
      // A replay must not restore a subsequently demoted coordinator.
      if (payload.coordinatorHome && !this.#homeWorkspace()) {
        this.ctx.storage.sql.exec(
          'INSERT INTO cloud_coordinator_home (id,workspace) VALUES (1,?)',
          payload.workspaceId,
        );
        this.#ensureCoordinator(payload.workspaceId, payload.starter);
      }
    });
  }

  async #provision(subject: string, orgId: string, intent: { name?: string; coordinatorHome?: boolean }) {
    const home = identityStub(this.env);
    const allocation = await home.allocateWorkspace(subject, orgId, intent);
    if ('error' in allocation) return new Response('workspace limit reached', { status: 429 });
    const { workspaceId, provisioningJobId: jobId } = allocation;
    try {
      await home.materializeWorkspaceAllocation({ orgId, workspaceId, ...(jobId ? { jobId } : {}) });
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 409)
        return Response.json({ error: 'Workspace allocation mismatch.' }, { status: 409 });
      // Allocation is durable. Its outbox will retry the same intent, not allocate another workspace.
      this.#assertActive();
      return Response.json({ workspaceId, pending: true }, { status: 202 });
    }
    this.#assertActive();
    return allocation;
  }

  /** Identity purge outbox consumer. Keep a permanent tombstone to fence stale deliveries. */
  async purgePersonalOrg(org: string): Promise<PurgeResult> {
    if (this.env.PO_CLOUD_MODE !== 'signed-in') throw new Error('Wrong storage mode');
    const prefixes = purgePrefixesFor('v1', 'signed-in', 'org', { orgId: org });
    if (this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(org).toString()) throw new Error('Wrong tenant');
    const purge = new StoragePurge(this.ctx.storage, `org:${org}`);
    const deadlines = new DoDeadlines(this.ctx.storage);
    const schedule = (at: number) => deadlines.set('purge', at);
    await schedule(Date.now() + 5000);
    this.ctx.storage.kv.put('purge-org', org);
    const previous = purge.begin();
    if (previous.status === 'complete') return previous;
    this.#rosterRead = undefined;
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO cloud_tombstone (id,state) VALUES (1,'tombstoned-purging')");
    purgeSealedCredentials(this.ctx.storage.sql, org);
    this.#providers = undefined;
    this.ctx.storage.sql.exec('DELETE FROM cloud_mcp_servers');
    this.ctx.storage.sql.exec(`DELETE FROM ${NETWORK_ATTENTION_TABLE}`);
    clearUsage(this.ctx.storage.sql);
    purgeVault(this.ctx.storage.sql);
    this.#auditTrail = undefined;
    purgeAuditTrailTables(this.ctx.storage.sql);
    this.ctx.storage.sql.exec('DELETE FROM cloud_network_state');
    await (await this.#calendar?.catch(() => undefined))?.close();
    this.#calendar = undefined;
    this.#calendarApi = undefined;
    const networkPrefix = sanitizePluginDbPrefix('@agimon-ai/po-network');
    for (const table of [...CALENDAR_TABLES, networkPrefix + '_intents', networkPrefix + '_controls'])
      if (
        this.ctx.storage.sql.exec('SELECT name FROM sqlite_master WHERE type=? AND name=?', 'table', table).toArray()
          .length
      )
        this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    await this.ctx.storage.delete(['calendar-due', 'calendar-org']);
    await new DoDeadlines(this.ctx.storage).reconcile({
      calendar: null,
      'calendar-worker': null,
      retention: null,
      'audit-retention': null,
    });
    await this.#capabilities.directory();
    this.ctx.storage.sql.exec('DELETE FROM po_network_capabilities');
    for (const socket of this.ctx.getWebSockets()) socket.close(1008, 'Organization deleted');
    const sessions = this.ctx.storage.sql
      .exec<{ id: string; workspace: string }>('SELECT id,workspace FROM cloud_sessions')
      .toArray();
    const children = new Map<string, string[]>();
    for (const workspace of this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM cloud_workspaces'))
      children.set(workspace.id, []);
    for (const session of sessions) {
      const ids = children.get(session.workspace) ?? [];
      ids.push(session.id);
      children.set(session.workspace, ids);
    }
    for (const [workspace, ids] of children) await this.#workspaceObject(org, workspace).purge(org, workspace, ids);
    // Retain the directory until every session purge succeeds, so retry can enumerate all of them.
    this.ctx.storage.sql.exec('DELETE FROM cloud_coordinator_roles');
    this.ctx.storage.sql.exec('DELETE FROM cloud_assistant_roles');
    this.ctx.storage.sql.exec('DELETE FROM cloud_coordinator_home');
    this.ctx.storage.sql.exec('DELETE FROM cloud_role_transitions');
    for (const [key] of this.ctx.storage.kv.list({ prefix: 'coordinator-remote:' })) this.ctx.storage.kv.delete(key);
    this.ctx.storage.sql.exec('DELETE FROM cloud_coordinator_starts');
    this.ctx.storage.sql.exec('DELETE FROM cloud_session_starters');
    this.ctx.storage.sql.exec('DELETE FROM cloud_session_launches');
    this.ctx.storage.sql.exec('DELETE FROM cloud_sessions');
    this.ctx.storage.sql.exec('DELETE FROM cloud_workspaces');
    let result: PurgeResult = previous;
    for (let i = 0; i < 2 * prefixes.length && result.status === 'pending'; i++)
      result = await purge.step(prefixes, this.env, schedule);
    if (result.status === 'complete')
      this.ctx.storage.sql.exec("UPDATE cloud_tombstone SET state='tombstoned-complete' WHERE id=1");
    return result;
  }

  #purged() {
    return this.ctx.storage.sql.exec('SELECT id FROM cloud_tombstone').toArray().length > 0;
  }
  #assertActive() {
    if (this.#purged()) throw new Error('Organization deleted');
  }

  /** Binding-only, from this org's sessions: one Calendar call, refused outside the calling session's reach. */
  async calendarCall(caller: CalendarCaller, request: CalendarCloudRequest) {
    if (caller.org === undefined) throw new Error('Wrong tenant');
    return (await this.#calendarAuthority(caller.org)).call(caller, request);
  }

  /** Binding-only: a session object booted or was released, so Calendar knows whether to wake it. */
  async calendarPresence(caller: CalendarCaller, live: boolean): Promise<void> {
    if (caller.org === undefined) throw new Error('Wrong tenant');
    await (await this.#calendarAuthority(caller.org)).presence(caller, live);
  }

  /** Binding-only, from this org's sessions: append one compact audit trail entry. */
  async auditAppend(caller: AuditCaller, mutation: AuditStoreMutation): Promise<void> {
    if (caller.org === undefined) throw new Error('Wrong tenant');
    await this.#auditAuthority(caller.org).append(caller, mutation);
  }

  /** Binding-only, from this org's sessions: query compact audit trail history. */
  async auditHistory(caller: AuditCaller, query: AuditStoreQuery): Promise<AuditHistoryPage> {
    if (caller.org === undefined) throw new Error('Wrong tenant');
    return this.#auditAuthority(caller.org).history(caller, query);
  }

  /** Binding-only: permanently purge one session's private audit history and anonymize shared rows. */
  async auditPurgeSession(caller: AuditCaller, sessionId: string): Promise<void> {
    if (caller.org === undefined) throw new Error('Wrong tenant');
    await this.#auditAuthority(caller.org).purgeSession(caller, sessionId);
  }

  /** A Calendar failure no caller waits on, such as a scheduled fire, in this object's log. */
  #calendarError(error: unknown): void {
    this.#logger.warn(`[po-network] Calendar: ${error instanceof Error ? error.message : String(error)}`);
  }

  #auditAuthority(org: string): OpenAuditAuthority {
    if (this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(org).toString()) throw new Error('Wrong tenant');
    this.#assertActive();
    return (this.#auditTrail ??= openAuditAuthority({
      scheduleRetention: () => scheduleAuditRetention(this.ctx.storage),
      storage: this.ctx.storage,
      authorityId: `org:${org}`,
      expectedOrg: org,
      // Membership generations belong to individuals, not shared org partition keys.
      verifyMembership: async (caller) => {
        const raw = await this.sessionStarter(org, caller.workspaceId, caller.sessionId);
        const starter = raw && parsePoSessionStarter(JSON.parse(raw));
        if (!starter || starter.org !== org || !starter.incarnation || starter.incarnation !== caller.orgIncarnation)
          return false;
        return (await this.sessionMember(starter.issuer, starter.subject, org)) === starter.incarnation;
      },
      isPurged: () => this.#purged(),
      resolveWorkspace: async (workspaceId) =>
        this.ctx.storage.sql
          .exec<{ id: string; name: string }>(
            'SELECT id,name FROM cloud_workspaces WHERE id=? AND org=?',
            workspaceId,
            org,
          )
          .toArray()[0],
      resolveSession: async (sessionId) =>
        this.ctx.storage.sql
          .exec<{ sessionId: string; workspaceId: string; name: string }>(
            'SELECT s.id AS sessionId,s.workspace AS workspaceId,s.name FROM cloud_sessions s JOIN cloud_workspaces w ON w.id=s.workspace WHERE s.id=? AND w.org=?',
            sessionId,
            org,
          )
          .toArray()[0],
    }));
  }

  /** The org's Calendar: one schedule for all its workspaces, firing into its session objects and other hosts. */
  async #calendarAuthority(org: string): Promise<OpenCalendarAuthority> {
    if (this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(org).toString()) throw new Error('Wrong tenant');
    this.#assertActive();
    if (!this.#calendar) await this.ctx.storage.put('calendar-org', org);
    return (this.#calendar ??= this.#calendarClient(org)
      .then((client) =>
        openCalendarAuthority({
          storage: this.ctx.storage,
          // This object's alarm also serves the relay and capability checks, so Calendar's deadline joins theirs.
          arm: async (at) => {
            if (at === undefined) await this.ctx.storage.delete('calendar-due');
            else await this.ctx.storage.put('calendar-due', at);
            await this.#scheduleRelayAlarm();
          },
          armWorker: (at) =>
            new DoDeadlines(this.ctx.storage).reconcile({
              'calendar-worker': this.#purged() ? null : (at ?? null),
            }),
          hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
          client,
          onError: (error) => this.#calendarError(error),
          resolveWorkspace: async (workspaceId) =>
            this.ctx.storage.sql
              .exec<{ id: string; name: string }>(
                'SELECT id,name FROM cloud_workspaces WHERE id=? AND org=?',
                workspaceId,
                org,
              )
              .toArray()[0],
          resolveSession: async (sessionId) =>
            this.ctx.storage.sql
              .exec<{ sessionId: string; workspaceId: string; name: string }>(
                'SELECT s.id AS sessionId,s.workspace AS workspaceId,s.name FROM cloud_sessions s JOIN cloud_workspaces w ON w.id=s.workspace WHERE s.id=? AND w.org=?',
                sessionId,
                org,
              )
              .toArray()[0],
          directory: async () => ({
            workspaces: this.ctx.storage.sql
              .exec<{ id: string; name: string }>('SELECT id,name FROM cloud_workspaces WHERE org=?', org)
              .toArray(),
            sessions: this.ctx.storage.sql
              .exec<{ id: string; workspace: string; name: string }>(
                'SELECT s.id,s.workspace,s.name FROM cloud_sessions s JOIN cloud_workspaces w ON w.id=s.workspace WHERE w.org=?',
                org,
              )
              .toArray()
              .map((row) => ({ sessionId: row.id, workspaceId: row.workspace, name: row.name })),
          }),
          createSession: async (workspaceId, name, startedByOf) => {
            const sql = this.ctx.storage.sql;
            if (!sql.exec('SELECT id FROM cloud_workspaces WHERE id=? AND org=?', workspaceId, org).toArray().length)
              return undefined;
            const since = new Date(Date.now() - 3_600_000).toISOString();
            if (
              sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM cloud_sessions WHERE created > ?', since).one()
                .count >= SESSION_CREATES_PER_HOUR
            )
              return undefined;
            const sessionId = crypto.randomUUID();
            this.ctx.storage.transactionSync(() => {
              sql.exec(
                'INSERT INTO cloud_sessions (id,workspace,name,created) VALUES (?,?,?,?)',
                sessionId,
                workspaceId,
                name.slice(0, 256) || sessionId,
                new Date().toISOString(),
              );
              // The owning session's recorded creator, only from the same workspace; none leaves it unattributed.
              if (startedByOf !== undefined) {
                sql.exec(
                  'INSERT INTO cloud_session_starters (session,starter) SELECT ?, t.starter FROM cloud_session_starters t JOIN cloud_sessions s ON s.id=t.session WHERE s.id=? AND s.workspace=?',
                  sessionId,
                  startedByOf,
                  workspaceId,
                );
                // A same-workspace owner may message the session placed for it.
                sql.exec(
                  'INSERT INTO cloud_session_launches (session,owner) SELECT ?, s.id FROM cloud_sessions s WHERE s.id=? AND s.workspace=?',
                  sessionId,
                  startedByOf,
                  workspaceId,
                );
              }
            });
            return { sessionId };
          },
          caller: (workspaceId, sessionId) => ({ org, workspaceId, sessionId }),
          session: (target) =>
            this.#sessionObject(org, target.workspaceId, target.sessionId) as unknown as CalendarSessionRpc,
        }),
      )
      .catch((error: unknown) => {
        this.#calendar = undefined;
        throw error;
      }));
  }

  /** Signs the org Calendar's cross-host fires with this object's host key, which never leaves it. */
  #calendarClient(org: string) {
    return createCloudCalendarClient({
      storage: this.ctx.storage,
      hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
      issuer: this.env.PO_IDENTITY_ISSUER!,
      networkId: org,
      now: () => Date.now(),
      fetch: (input, init) => {
        const request = new Request(input, init);
        return new URL(request.url).origin === this.env.PO_IDENTITY_ISSUER
          ? identityStub(this.env).fetch(request)
          : fetch(request);
      },
      sign: async (tag, fields) => this.#network.signBytes(attestationBytes(tag, fields)),
      endpoint: async (hostId) =>
        this.#network
          .roster(org)
          .hosts.find((host) => host.hostId === hostId)
          ?.endpoints.find((endpoint) => new URL(endpoint).protocol === 'https:'),
    });
  }

  /** Binding-only. Session identity is checked independently of the search payload. */
  async codexWebSearch(org: string, workspaceId: string, sessionId: string, body: string, requestId?: string) {
    if (!this.#searchPolicy?.admittedProfile) return 'capability_unavailable' as const;
    this.#assertSession(org, workspaceId, sessionId);
    return this.#codexRequests.run(workspaceId, sessionId, requestId, async (signal) => {
      const entry = await this.#providerOwner(org);
      const result = await ownerWebSearch(
        sessionId,
        body,
        entry.store.credentials,
        entry.searchAuthority?.(workspaceId, sessionId),
        signal,
      );
      this.#assertSession(org, workspaceId, sessionId);
      return result;
    });
  }

  async imageSessionAllowed(org: string, workspaceId: string, sessionId: string) {
    if (!this.#searchPolicy?.images) return false;
    this.#assertSession(org, workspaceId, sessionId);
    const entry = await this.#providerOwner(org);
    const admitted = await entry.imageAuthority?.(workspaceId, sessionId).admitted();
    this.#assertSession(org, workspaceId, sessionId);
    return admitted === true;
  }

  /** Binding-only image request. The owner rechecks its independent image grant. */
  async codexGenerateImage(
    org: string,
    workspaceId: string,
    sessionId: string,
    request: CloudImageRequest,
    maxBytes: number,
    requestId?: string,
  ) {
    if (!this.#searchPolicy?.images) return 'capability_unavailable' as const;
    this.#assertSession(org, workspaceId, sessionId);
    return this.#codexRequests.run(workspaceId, sessionId, requestId, async (signal) => {
      const entry = await this.#providerOwner(org);
      const result = await ownerGenerateImage(
        request,
        maxBytes,
        entry.store.credentials,
        entry.imageAuthority?.(workspaceId, sessionId),
        signal,
      );
      this.#assertSession(org, workspaceId, sessionId);
      return result;
    });
  }

  cancelCodexRequest(org: string, workspaceId: string, sessionId: string, requestId: string) {
    this.#assertSession(org, workspaceId, sessionId);
    this.#codexRequests.cancel(workspaceId, sessionId, requestId);
  }

  /** Trusted session RPC: provider auth for one request. The session uses it once and never stores it. */
  async providerResolveAuth(org: string, workspaceId: string, sessionId: string, provider: string) {
    this.#assertSession(org, workspaceId, sessionId);
    const result = await (await this.#providerOwner(org)).owner.service.resolveAuth(provider);
    this.#assertActive();
    return result;
  }

  /** Trusted session RPC: the org's provider snapshot, which holds no secret. */
  async providerSnapshot(org: string, workspaceId: string, sessionId: string, sinceVersion?: number) {
    this.#assertSession(org, workspaceId, sessionId);
    return (await this.#providerOwner(org)).owner.service.snapshot(sinceVersion);
  }

  /** Trusted session RPC: re-reads provider auth and, when allowed, dynamic model catalogs. */
  async providerRefresh(org: string, workspaceId: string, sessionId: string, allowNetwork?: boolean) {
    this.#assertSession(org, workspaceId, sessionId);
    return (await this.#providerOwner(org)).owner.service.refresh(
      allowNetwork === undefined ? undefined : { allowNetwork },
    );
  }

  /** The org's credential owner, built once per object life after the legacy single key moves into it. */
  #providerOwner(org: string): Promise<ProviderOwnerEntry> {
    this.#providers ??= (async () => {
      const entry = openProviderOwner(
        this.ctx.storage.sql,
        org,
        this.env.PO_ORG_KEY_WRAP,
        'po-network',
        this.#searchPolicy && {
          policy: this.#searchPolicy,
          member: (workspaceId, sessionId) => {
            this.#assertSession(org, workspaceId, sessionId);
            const row = this.ctx.storage.sql
              .exec<{ starter: string }>('SELECT starter FROM cloud_session_starters WHERE session=?', sessionId)
              .toArray()[0];
            const starter = row && parsePoSessionStarter(JSON.parse(row.starter) as unknown);
            if (!starter || starter.org !== org) return undefined;
            return this.#network
              .roster(org)
              .members.find(
                ({ principal }) => principal.issuer === starter.issuer && principal.subject === starter.subject,
              )?.principal;
          },
        },
        this.#logger,
      );
      return entry;
    })().catch((error: unknown) => {
      this.#providers = undefined;
      throw error;
    });
    return this.#providers;
  }

  /** Trusted session composition RPC: the org's URL MCP servers with header values unsealed. */
  async sessionMcpServers(org: string, workspaceId: string, sessionId: string): Promise<PoMcpRemoteServer[]> {
    this.#assertSession(org, workspaceId, sessionId);
    const rows = this.ctx.storage.sql
      .exec<{ name: string; url: string; wrapped: string; sealed: string }>(
        'SELECT name,url,wrapped,sealed FROM cloud_mcp_servers ORDER BY name',
      )
      .toArray();
    const servers = await Promise.all(
      rows.map(async (row) => ({
        name: row.name,
        url: row.url,
        headers: JSON.parse(await openSecret(this.env.PO_ORG_KEY_WRAP, row, `${org}/mcp/${row.name}`)) as Record<
          string,
          string
        >,
      })),
    );
    this.#assertActive();
    return servers;
  }

  async sessionComputerReserve(org: string, workspaceId: string, sessionId: string, requestId: string, until: number) {
    this.#assertSession(org, workspaceId, sessionId);
    return this.ctx.storage.transactionSync(() =>
      reserveComputerUsage(this.ctx.storage.sql, sessionId, requestId, until),
    );
  }

  /** Trusted session composition RPC: charges the org's seconds of one usage kind for today. `0` only reads. */
  async sessionUsageSeconds(
    org: string,
    workspaceId: string,
    sessionId: string,
    kind: UsageKind,
    seconds: number,
  ): Promise<UsageTotal> {
    this.#assertSession(org, workspaceId, sessionId);
    return chargeUsageSeconds(this.ctx.storage.sql, usageKind(kind), seconds);
  }

  /** Trusted session composition RPC: holds, refreshes or frees this session's open slot of one kind in the org. */
  async sessionUsageOpen(
    org: string,
    workspaceId: string,
    sessionId: string,
    kind: UsageKind,
    open: boolean,
  ): Promise<UsageSlot> {
    this.#assertSession(org, workspaceId, sessionId);
    return holdUsageSlot(this.ctx.storage.sql, usageKind(kind), sessionId, open);
  }

  /** Trusted session composition RPC: what the session waits on the person for, shown in the session list. */
  async sessionAttention(org: string, workspaceId: string, sessionId: string, state: SessionAttention): Promise<void> {
    this.#assertSession(org, workspaceId, sessionId);
    writeSessionAttention(this.ctx.storage.sql, NETWORK_ATTENTION_TABLE, sessionId, state);
  }

  /** A session must still belong to this tenant and workspace at the point of commit. */
  async sessionVault(
    org: string,
    workspaceId: string,
    sessionId: string,
    operation: VaultAccountOperation,
    input: VaultAccountRequest,
  ) {
    const assertActive = () => this.#assertSession(org, workspaceId, sessionId);
    assertActive();
    return vaultRequest(
      { ...this.#vault(org), assertActive, caller: JSON.stringify(['session', workspaceId, sessionId]) },
      operation,
      input,
    );
  }

  /**
   * A host's vault operation, after its proof was checked. Org `vault.*` ops reach the org vault for
   * any host whose owner belongs to the org. Member `vault.member.*` ops reach `member_vault_entries`
   * partitioned by `spacePersonKey(issuer, subject)` of either the proven host's owner or a verified
   * `po/grant/v1` subject.
   */
  async #hostVault(
    org: string,
    host: { hostId: string; owner: { issuer: string; subject: string }; enrollmentGeneration?: number },
    operation: VaultAccountOperation | VaultMemberOperation,
    body: string,
  ) {
    if (isVaultAccountOperation(operation)) {
      const subject = host.owner.subject;
      const isMember = async () => Boolean(await identityStub(this.env).orgRole(subject, org));
      if (!(await isMember())) return { ok: false, code: 'denied' } as const;
      if (body.length > MAX_VAULT_BODY) return { ok: false, code: 'invalid' } as const;
      let input: unknown;
      try {
        input = JSON.parse(body || '{}');
      } catch {
        return { ok: false, code: 'invalid' } as const;
      }
      return vaultRequest(
        { ...this.#vault(org), canCommit: isMember, caller: JSON.stringify(['host', subject, host.hostId]) },
        operation,
        input as VaultAccountRequest,
      );
    }
    if (body.length > MAX_VAULT_BODY) return { ok: false, code: 'invalid' } as const;
    let raw: unknown;
    try {
      raw = JSON.parse(body || '{}');
    } catch {
      return { ok: false, code: 'invalid' } as const;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, code: 'invalid' } as const;
    const record = raw as Record<string, unknown>;
    const { grant, workspaceId, actingPrincipal, ...vaultInput } = record;
    const innerOp = operation.replace('vault.member.', 'vault.') as VaultAccountOperation;
    if ('grant' in record) {
      const verified = await this.#verifyMemberVaultGrant(org, host, operation, grant, workspaceId);
      if (!verified.ok) return verified;
      return vaultRequest(
        {
          ...this.#vault(org),
          member: verified.member,
          canCommit: verified.isMember,
          caller: JSON.stringify(['host-grant', verified.subject, host.hostId, verified.grantId]),
        },
        innerOp,
        vaultInput as VaultAccountRequest,
      );
    }
    if (actingPrincipal !== undefined) return { ok: false, code: 'denied' } as const;
    if (!this.env.PO_IDENTITY_ISSUER || host.owner.issuer !== this.env.PO_IDENTITY_ISSUER || !host.owner.subject)
      return { ok: false, code: 'denied' } as const;
    const isMember = async () => Boolean(await identityStub(this.env).orgRole(host.owner.subject, org));
    if (!(await isMember())) return { ok: false, code: 'denied' } as const;
    const member = await spacePersonKey({ issuer: host.owner.issuer, subject: host.owner.subject });
    return vaultRequest(
      {
        ...this.#vault(org),
        member,
        canCommit: isMember,
        caller: JSON.stringify(['host', host.owner.subject, host.hostId]),
      },
      innerOp,
      vaultInput as VaultAccountRequest,
    );
  }

  async #verifyMemberVaultGrant(
    org: string,
    host: { hostId: string; owner: { issuer: string; subject: string }; enrollmentGeneration?: number },
    operation: VaultMemberOperation,
    rawGrant: unknown,
    workspaceId: unknown,
  ): Promise<
    | {
        readonly ok: true;
        readonly member: string;
        readonly subject: string;
        readonly grantId: string;
        readonly isMember: () => Promise<boolean>;
      }
    | { readonly ok: false; readonly code: 'denied' | 'revoked' | 'expired' }
  > {
    if (
      !rawGrant ||
      typeof rawGrant !== 'object' ||
      Array.isArray(rawGrant) ||
      Object.keys(rawGrant).sort().join(',') !== 'payload,signature,tag'
    )
      return { ok: false, code: 'denied' };
    const envelope = rawGrant as FederationEnvelope<'po/grant/v1'>;
    const g = envelope.payload as Partial<FederationGrant> | undefined;
    if (
      envelope.tag !== 'po/grant/v1' ||
      typeof envelope.signature !== 'string' ||
      !envelope.signature ||
      !g ||
      typeof g !== 'object' ||
      Array.isArray(g) ||
      g.redelegable !== false ||
      typeof g.issuer !== 'string' ||
      !g.issuer ||
      typeof g.subject !== 'string' ||
      !g.subject ||
      typeof g.deviceKeyId !== 'string' ||
      !g.deviceKeyId ||
      typeof g.grantId !== 'string' ||
      !g.grantId ||
      typeof g.networkId !== 'string' ||
      typeof g.callingHostId !== 'string' ||
      typeof g.targetHostId !== 'string' ||
      !Array.isArray(g.operations)
    )
      return { ok: false, code: 'denied' };
    const grant = g as FederationGrant;
    const home = identityStub(this.env);
    const authority = await home.federationAuthority({
      issuer: grant.issuer,
      subject: grant.subject,
      org,
      deviceKeyId: grant.deviceKeyId,
    });
    // 1. Signature
    let fields: string[];
    try {
      fields = federationEnvelopeFields(grant);
    } catch {
      return { ok: false, code: 'denied' };
    }
    if (
      !authority ||
      !verifyDeviceSignature(
        authority.devicePublicKey,
        'po/grant/v1',
        fields,
        envelope.signature,
        workerWebSecurityCrypto,
      )
    )
      return { ok: false, code: 'denied' };
    // 2. Revocation epoch
    if (
      authority.deviceRevoked ||
      (grant.revocationEpoch ?? 0) !== authority.revocationEpoch ||
      (authority.orgRevocationEpoch !== undefined &&
        grant.orgRevocationEpoch !== undefined &&
        grant.orgRevocationEpoch !== authority.orgRevocationEpoch)
    )
      return { ok: false, code: 'revoked' };
    // 3. Expiry
    const now = Date.now();
    if (
      typeof grant.expiresAt !== 'number' ||
      typeof grant.notBefore !== 'number' ||
      now >= grant.expiresAt ||
      now < grant.notBefore ||
      !verifyEnvelope(authority.devicePublicKey, 'po/grant/v1', envelope, now, workerWebSecurityCrypto)
    )
      return { ok: false, code: 'expired' };
    // 4. Issuer + subject
    if (!this.env.PO_IDENTITY_ISSUER || grant.issuer !== this.env.PO_IDENTITY_ISSUER || !grant.subject)
      return { ok: false, code: 'denied' };
    // 5. Network and workspace
    if (grant.networkId !== org) return { ok: false, code: 'denied' };
    if (typeof grant.workspaceId !== 'string' || !grant.workspaceId) return { ok: false, code: 'denied' };
    if (workspaceId !== undefined && (typeof workspaceId !== 'string' || grant.workspaceId !== workspaceId))
      return { ok: false, code: 'denied' };
    if (
      grant.workspaceId !== 'account' &&
      !(await home.isWorkspaceAllocatedToOrg(grant.subject, org, grant.workspaceId))
    )
      return { ok: false, code: 'denied' };
    // 6. Calling host equals proven caller (grant audience/host)
    const cloudHostId = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
    if (grant.callingHostId !== host.hostId || grant.targetHostId !== cloudHostId) return { ok: false, code: 'denied' };
    if (
      grant.callingEnrollmentGeneration !== undefined &&
      (host.enrollmentGeneration ?? 1) !== grant.callingEnrollmentGeneration
    )
      return { ok: false, code: 'denied' };
    // 7. Operations includes vault.member.<op>
    if (!grant.operations.includes(operation)) return { ok: false, code: 'denied' };
    // 8. Person is still an org member
    const isMember = async () => Boolean(await home.orgRole(grant.subject, org));
    if (!(await isMember())) return { ok: false, code: 'denied' };
    // Member derives ONLY from the signed grant issuer+subject, never actingPrincipal.
    const member = await spacePersonKey({ issuer: grant.issuer, subject: grant.subject });
    return { ok: true, member, subject: grant.subject, grantId: grant.grantId, isMember };
  }

  /**
   * The global settings document of the member who owns the proven host. A host never reads another
   * member's settings: each person grants their own, and the host applies them to that person's sessions only.
   */
  async #hostGlobalSettings(org: string, subject: string) {
    try {
      return { ok: true, ...(await identityStub(this.env).readMemberSettings(subject, org)) } as const;
    } catch {
      // A former member or a missing org reads as unavailable; the host keeps its cached copy.
      return { ok: false, code: 'unavailable' } as const;
    }
  }

  #vault(org: string): VaultStoreContext {
    return {
      sql: this.ctx.storage.sql,
      secret: this.env.PO_VAULT_KEY,
      org,
      assertActive: () => this.#assertActive(),
    };
  }

  #assertSession(org: string, workspaceId: string, sessionId: string) {
    if (this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(org).toString()) throw new Error('Wrong tenant');
    if (
      !this.ctx.storage.sql
        .exec('SELECT id FROM cloud_sessions WHERE id=? AND workspace=?', sessionId, workspaceId)
        .toArray().length
    )
      throw new Error('Unknown session');
    this.#assertActive();
  }

  /** The opt-in private relay, held by the per-host object named `private-relay:<org>:<host>`. */
  #relayBroker(): PrivateRelayBroker {
    return (this.#privateRelay ??= new PrivateRelayBroker(this.ctx, this.env));
  }

  // Internal RPC: these methods have no corresponding public fetch route.
  cloudStatus(org: string, hostId: string, generation: number, deviceAdmissionId?: string) {
    return this.#relayBroker().cloudStatus(org, hostId, generation, deviceAdmissionId);
  }

  invalidateCloud(generation: number, deviceAdmissionId?: string, revokedAt?: number) {
    return this.#relayBroker().invalidateAdmission(generation, deviceAdmissionId, revokedAt);
  }

  cloudOnline(org: string, hostId: string, generation: number): boolean {
    return this.#relayBroker().cloudOnline(org, hostId, generation);
  }

  cloudClosedAtLimit(org: string, hostId: string, generation: number): Promise<string | undefined> {
    return this.#relayBroker().cloudClosedAtLimit(org, hostId, generation);
  }

  cloudFetch(org: string, hostId: string, generation: number, requestId: string, request: Request): Promise<Response> {
    return this.#relayBroker().cloudFetch(org, hostId, generation, requestId, request);
  }

  cancelCloudFetch(requestId: string): Promise<void> {
    return this.#relayBroker().cancelCloudFetch(requestId);
  }

  override fetch(request: Request): Promise<Response> {
    return edgeEvent(this.env, this.ctx, 'network', 'fetch', () => this.#fetch(request));
  }

  async #fetch(request: Request): Promise<Response> {
    if (privateRelayRoute(request)) return this.#relayBroker().fetch(request);
    const route = cloudRoute(request);
    if (!route || this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(route.org).toString())
      return new Response('forbidden', { status: 403 });
    if (this.#purged()) return new Response('Gone', { status: 410 });
    const home = identityStub(this.env);
    let stagedBody: import('./federationStaging').StagedBody | undefined;
    try {
      if (route.operation === 'GET:relay') return await this.#relay(request, route.org);
      if (route.operation === `POST:network/${GLOBAL_SETTINGS_READ_OPERATION}`) {
        const owner = this.#network.roster(route.org).members.find((member) => member.role === 'owner');
        if (!owner) return new Response('roster unavailable', { status: 403 });
        await this.#syncRoster(owner.principal.subject, route.org, false);
        const verified = await verifyCloudFederationRequest(request, {
          bodyMode: 'json',
          storage: this.ctx.storage,
          input: {
            token: request.headers.get('x-po-identity-token') ?? '',
            envelope: JSON.parse(request.headers.get('x-po-federation-envelope') ?? 'null'),
            grant: JSON.parse(request.headers.get('x-po-federation-grant') ?? 'null'),
            networkId: route.org,
            org: route.org,
            workspaceId: 'account',
            operation: GLOBAL_SETTINGS_READ_OPERATION,
          },
          ports: {
            crypto: workerWebSecurityCrypto,
            hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
            now: Date.now,
            issuer: async (issuer) => {
              if (issuer !== this.env.PO_IDENTITY_ISSUER) return undefined;
              const response = await home.fetch(new Request(`${issuer}/api/auth/jwks`));
              if (!response.ok) throw new Error('Issuer unavailable');
              return { issuer, jwks: (await response.json()) as FederationIssuerPin['jwks'], fetchedAt: Date.now() };
            },
            fetchJwks: async (issuer) => {
              if (issuer !== this.env.PO_IDENTITY_ISSUER) throw new Error('Unpinned issuer');
              const response = await home.fetch(new Request(`${issuer}/api/auth/jwks`));
              if (!response.ok) throw new Error('Issuer unavailable');
              return (await response.json()) as FederationIssuerPin['jwks'];
            },
            saveIssuer: async () => {},
            authority: async (principal, org, deviceKeyId) =>
              home.federationAuthority({ ...principal, org, deviceKeyId }),
            hostKey: async (hostId, networkId) => home.hostKey(networkId, hostId),
            hostEnrollmentGeneration: async (hostId, networkId) =>
              this.#network.roster(networkId).hosts.find((entry) => entry.hostId === hostId)?.enrollmentGeneration ?? 1,
            authorize: async (verified, _input, grant) => {
              if (!verified.via || !grant || Object.keys(grant.constraints).length) return false;
              const roster = this.#network.roster(route.org);
              const host = roster.hosts.find((entry) => entry.hostId === grant.callingHostId);
              // Any member may grant their own settings, and only to a host they own.
              return (
                roster.members.some(
                  (member) =>
                    member.principal.issuer === verified.principal.issuer &&
                    member.principal.subject === verified.principal.subject,
                ) &&
                host?.owner.issuer === verified.principal.issuer &&
                host.owner.subject === verified.principal.subject
              );
            },
          },
        });
        if (verified instanceof Response) return verified;
        const { caller } = verified;
        const answer = await this.#hostGlobalSettings(route.org, caller.principal.subject);
        return Response.json({ ...answer, binding: { ...caller.principal, org: route.org } });
      }
      if (
        (route.operation.startsWith('POST:network/') ||
          route.operation === 'GET:capabilities' ||
          route.operation === 'GET:network/capabilities') &&
        request.headers.has('x-po-host-proof')
      ) {
        const operation =
          route.operation === 'GET:capabilities' || route.operation === 'GET:network/capabilities'
            ? 'capabilities'
            : route.operation.slice('POST:network/'.length);
        if (
          !isVaultAccountOperation(operation) &&
          !isVaultMemberOperation(operation) &&
          ![
            'coordinator.vote',
            'coordinator.lease',
            'configuration.promise',
            'configuration.accept',
            'configuration.activate',
            'configuration.history',
            'configuration.genesis',
            'roster.read',
            'directory.discover',
            'directory.publish',
            'directory.read',
            'capabilities',
            GLOBAL_SETTINGS_READ_OPERATION,
          ].includes(operation)
        )
          return new Response('host operation refused', { status: 403 });
        if (
          !this.#network.read('election') &&
          ((operation.startsWith('configuration.') && operation !== 'configuration.genesis') ||
            operation.startsWith('coordinator.'))
        )
          return new Response('configuration unavailable', { status: 403 });
        const owner = this.#network.roster(route.org).members.find((member) => member.role === 'owner');
        if (!owner) return new Response('roster unavailable', { status: 403 });
        await this.#syncRoster(owner.principal.subject, route.org, false);
        const proof = JSON.parse(
          request.headers.get('x-po-host-proof') ?? 'null',
        ) as import('@agimon-ai/po-web-security').SignedFederationEnvelope<
          {
            networkId: string;
            hostId: string;
            destination: string;
            method: string;
            path: string;
            bodyHash: string;
            nonce: string;
            issuedAt: number;
            expiresAt: number;
          },
          'po/host-request/v1'
        >;
        const p = proof?.payload;
        const host = this.#network.roster(route.org).hosts.find((host) => host.hostId === p?.hostId);
        const body = await request.text();
        if (
          new URL(request.url).protocol !== 'https:' ||
          !host ||
          ([
            'coordinator.vote',
            'coordinator.lease',
            'configuration.promise',
            'configuration.accept',
            'configuration.activate',
          ].includes(operation) &&
            !committedVoters(this.#network.election(route.org)).includes(host.hostId)) ||
          !verifyHostProof(
            host.publicKey,
            proof,
            {
              networkId: route.org,
              hostId: host.hostId,
              destination: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
              method: request.method,
              path: new URL(request.url).pathname,
              bodyHash: federationDigest(body, workerWebSecurityCrypto),
            },
            Date.now(),
            workerWebSecurityCrypto,
          ) ||
          !(await createDoFederationReplayStore(this.ctx.storage).admit(
            `network-host:${route.org}:${host.hostId}`,
            p.nonce,
            p.expiresAt,
            Date.now(),
          ))
        )
          return new Response('host proof refused', { status: 403 });
        if (operation === 'directory.discover') {
          const directory = this.#directory(route.org);
          const result =
            directory && !new URL(request.url).search && this.#network.trustedKey(route.org, host.hostId)
              ? await directory.respond(host.hostId, JSON.parse(body)).catch(() => undefined)
              : undefined;
          return Response.json(result ?? { sessions: [] }, { headers: { 'cache-control': 'no-store' } });
        }
        if (operation === 'capabilities')
          return Response.json(await this.#capabilities.own(this.#network.roster(route.org)));
        if (isVaultAccountOperation(operation) || isVaultMemberOperation(operation))
          return Response.json(await this.#hostVault(route.org, host, operation, body));
        return Response.json(
          await this.#routeNetwork(route.org, host.owner.subject, operation, JSON.parse(body), host.hostId),
        );
      }
      const jwks = async () => {
        const response = await home.fetch(new Request(`${this.env.PO_IDENTITY_ISSUER}/api/auth/jwks`));
        if (!response.ok) throw new Error('Issuer unavailable');
        return (await response.json()) as FederationIssuerPin['jwks'];
      };
      const directory = route.operation === 'directory.discover';
      const execution = route.operation.startsWith('execution.');
      if (
        (route.operation === 'execution.probe' || route.operation === 'execution.admit') &&
        this.env.PO_MESH_SAME_OWNER_EXECUTION !== 'on'
      )
        return new Response('Execution unavailable', { status: 403 });
      if (
        (directory || execution || route.operation.startsWith('chat.')) &&
        request.headers.has('x-po-identity-token')
      ) {
        const owner = this.#network.roster(route.org).members.find((member) => member.role === 'owner');
        if (!owner) return new Response('roster unavailable', { status: 403 });
        await this.#syncRoster(owner.principal.subject, route.org, false, true);
      }
      const space = route.operation.endsWith(':space');
      const bodyless = ['GET', 'HEAD', 'DELETE'].includes(request.method);
      const proof = route.auth === 'session' ? undefined : cloudProof(request, route);
      const verified =
        route.auth === 'session'
          ? await this.#sessionCaller(request, route)
          : await verifyAndRouteChat(
              request,
              {
                storage: this.ctx.storage,
                bodyMode: bodyless ? 'none' : space ? 'stream-staged' : 'json',
                bucket:
                  this.env.PO_ARTIFACTS &&
                  new StoragePurge(this.ctx.storage, `org:${route.org}`).guard('PO_ARTIFACTS', this.env.PO_ARTIFACTS),
                input: proof!,
                ports: {
                  crypto: workerWebSecurityCrypto,
                  hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
                  now: Date.now,
                  issuer: async (issuer) =>
                    issuer === this.env.PO_IDENTITY_ISSUER ? { issuer, jwks: await jwks() } : undefined,
                  fetchJwks: async (issuer) => {
                    if (issuer !== this.env.PO_IDENTITY_ISSUER) throw new Error('Unpinned issuer');
                    return jwks();
                  },
                  saveIssuer: async () => {}, // Keys are read from the configured identity binding, never a request URL.
                  authority: async (principal, org, deviceKeyId) =>
                    home.federationAuthority({ ...principal, org, deviceKeyId }),
                  hostKey: async (hostId, networkId) => home.hostKey(networkId, hostId),
                  hostEnrollmentGeneration: async (id, network) => {
                    const host = this.#network.roster(network).hosts.find((entry) => entry.hostId === id);
                    return host ? (host.enrollmentGeneration ?? 1) : undefined;
                  },
                  authorize: async (verified, _input, grant) => {
                    if (verified.via) {
                      if (
                        !grant ||
                        (!execution &&
                          !directory &&
                          (!route.operation.startsWith('chat.') || Object.keys(grant.constraints).length))
                      )
                        return false;
                      const roster = this.#network.roster(verified.org);
                      const host = roster.hosts.find((entry) => entry.hostId === verified.via?.callingHostId);
                      if (
                        !host ||
                        !roster.hostTrust?.[host.hostId] ||
                        host.owner.issuer !== verified.principal.issuer ||
                        host.owner.subject !== verified.principal.subject
                      )
                        return false;
                    }
                    return route.workspaceId
                      ? home.isWorkspaceAllocatedToOrg(verified.principal.subject, verified.org, route.workspaceId)
                      : Boolean(await home.orgRole(verified.principal.subject, verified.org));
                  },
                },
              },
              {
                sealedRelay: this.env.PO_MESH_SEALED_RELAY_RPC === 'on',
                crossPersonChat: this.crossPersonChatEnabled(),
                member: async (subject) => Boolean(await home.orgRole(subject, route.org)),
                refresh: async () => {
                  const owner = this.#network.roster(route.org).members.find((member) => member.role === 'owner');
                  if (!owner) throw new Error('Roster unavailable');
                  await this.#syncRoster(owner.principal.subject, route.org, false);
                  return this.#network.roster(route.org);
                },
                transport: () => this.federationTransport(route.org, true),
              },
            );
      if (verified instanceof Response) return verified;
      const caller = 'caller' in verified ? verified.caller : verified;
      const signed = 'caller' in verified ? verified : undefined;
      stagedBody = signed?.stagedBody;
      const forwardJson = (url: URL) =>
        signed
          ? new Request(url, { method: request.method, headers: request.headers, body: signed.rawBody ?? null })
          : new Request(url, request);
      const readJson = async () => (signed ? signed.json : request.json());
      this.#assertActive();
      if (route.operation === 'POST:local-launch') {
        const denied = () => new Response('Execution unavailable', { status: 403 });
        const { org, workspaceId } = route;
        if (route.auth !== 'session' || this.env.PO_MESH_SAME_OWNER_EXECUTION !== 'on') return denied();
        const row = this.ctx.storage.sql
          .exec<{ session: string }>('SELECT session FROM cloud_coordinator_roles WHERE workspace=?', workspaceId)
          .toArray()[0];
        if (!row) return denied();
        const result = await this.#sessionObject(org, workspaceId, row.session).browserLaunch(
          org,
          workspaceId,
          row.session,
          caller.principal,
          await readJson(),
        );
        return result ? Response.json(result, { headers: { 'cache-control': 'no-store' } }) : denied();
      }
      if (directory) {
        const body = signed?.json;
        const grant = proof?.grant?.payload;
        const service = this.#directory(route.org);
        if (
          !service ||
          !caller.via ||
          !grant ||
          !body ||
          typeof body !== 'object' ||
          Object.keys(body).length !== 3 ||
          !('sessionId' in body) ||
          !('parentGeneration' in body) ||
          !('input' in body) ||
          !directoryGrant(grant, body.sessionId, body.parentGeneration) ||
          !body.input ||
          typeof body.input !== 'object' ||
          !('workspaceId' in body.input) ||
          body.input.workspaceId !== route.workspaceId ||
          (await home.orgRole(caller.principal.subject, route.org)) !== 'owner'
        )
          return new Response(null, { status: 403 });
        const value = await service.respond(caller.via.callingHostId, body.input);
        return Response.json(value, { headers: { 'cache-control': 'no-store' } });
      }
      if (execution) {
        const denied = () => new Response('Execution unavailable', { status: 403 });
        if (!signed || !caller.via) return denied();
        const grant = proof?.grant;
        if (!grant || !cloudExecutionGrant(grant.payload, route.operation, signed.json)) return denied();
        const coordinatorId = this.ctx.storage.sql
          .exec<{ session: string }>('SELECT session FROM cloud_coordinator_roles WHERE workspace=?', route.workspaceId)
          .toArray()[0]?.session;
        if (!coordinatorId) return new Response('Execution unavailable', { status: 409 });
        const context: CloudExecutionContext = {
          caller,
          grant,
          host: { networkId: route.org, hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud' },
          workspaceId: route.workspaceId,
          coordinatorId,
          operation: route.operation.slice('execution.'.length) as CloudExecutionContext['operation'],
        };
        if (!(await this.executionAuthorized(context))) return denied();
        const result = await this.#sessionObject(route.org, route.workspaceId, coordinatorId).execution(
          context,
          signed.json,
          await cloudExecutionJournal(
            fromSqliteDatabase(new DurableObjectDatabase(this.ctx.storage), DURABLE_OBJECT_SQLITE_DB_CAPABILITIES),
            context,
          ),
        );
        return new Response(result.body, { status: result.status, headers: { 'content-type': 'application/json' } });
      }
      const metadata = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
      if (metadata.status === 'ok') await this.observeClientDevice({ orgId: route.org, metadata: metadata.metadata });
      if (route.operation === 'GET:client-devices') return Response.json({ devices: await this.#clientDevices.list() });
      if (route.operation === 'PATCH:client-devices') {
        if (request.headers.get('x-po-csrf') !== '1') return new Response('forbidden', { status: 403 });
        const body = (await readJson()) as { deviceName?: unknown } | null;
        if (!normalizeClientDeviceName(body?.deviceName))
          return Response.json({ error: 'Invalid client device name.' }, { status: 400 });
        const device = await this.#clientDevices.rename(
          decodeURIComponent(new URL(request.url).pathname.split('/').at(-1)!),
          body?.deviceName,
        );
        return Response.json(device ? { device } : { error: 'Device not found.' }, { status: device ? 200 : 404 });
      }
      if (route.operation === 'POST:voters') {
        await this.#syncRoster(caller.principal.subject, route.org, false);
        const owner = this.#network.roster(route.org).members.find((member) => member.role === 'owner')?.principal;
        if (
          !owner ||
          caller.via ||
          owner.issuer !== caller.principal.issuer ||
          owner.subject !== caller.principal.subject ||
          (await home.orgRole(caller.principal.subject, route.org)) !== 'owner'
        )
          return new Response('owner required', { status: 403 });
        const authority = await home.federationAuthority({
          ...caller.principal,
          org: route.org,
          deviceKeyId: caller.device.keyId,
        });
        const input: unknown = await readJson();
        if (
          !input ||
          typeof input !== 'object' ||
          !('change' in input) ||
          !input.change ||
          typeof input.change !== 'object' ||
          !('authorization' in input) ||
          typeof input.authorization !== 'string'
        )
          return new Response('invalid change', { status: 400 });
        const change = { ...input.change, signature: input.authorization };
        if (
          !isVoterAuthorization(change) ||
          change.network !== route.org ||
          !authority ||
          !verifyDeviceSignature(
            authority.devicePublicKey,
            'po/roster/v1',
            voterChangeFields(change).map(String),
            input.authorization,
            workerWebSecurityCrypto,
          )
        )
          return new Response('invalid authorization', { status: 403 });
        if (!this.#network.read('election')) return new Response('configuration unavailable', { status: 403 });
        if (!(await this.#readyToVote(route.org))) return new Response('configuration unavailable', { status: 403 });
        const certificate = await this.#configurationFor(route.org).propose(change);
        await this.#scheduleRelayAlarm();
        return Response.json(certificate);
      }
      if (route.operation === 'GET:roster' || route.operation.startsWith('POST:network/')) {
        if (route.operation !== 'POST:network/roster.apply')
          await this.#syncRoster(caller.principal.subject, route.org);
        if (route.operation === 'GET:roster')
          return Response.json(await this.#memberRoster(caller.principal.subject, route.org));
        const input: unknown = await readJson();
        const routeOperation = route.operation.slice('POST:network/'.length);
        return Response.json(await this.#routeNetwork(route.org, caller.principal.subject, routeOperation, input));
      }
      if (route.operation === 'GET:compositions')
        return this.#compositions(request, route.org, caller.principal.subject);
      if (['GET:consents', 'POST:consents', 'DELETE:consents', 'GET:config', 'PUT:config'].includes(route.operation)) {
        await this.#syncRoster(caller.principal.subject, route.org);
        const roster = this.#network.roster(route.org);
        const owner = roster.hosts.find((host) => host.hostId === (this.env.PO_CLOUD_HOST_ID ?? 'po-cloud'))?.owner;
        if (
          !owner ||
          owner.issuer !== caller.principal.issuer ||
          owner.subject !== caller.principal.subject ||
          caller.via ||
          (await home.orgRole(caller.principal.subject, route.org)) !== 'owner'
        )
          return new Response('owner required', { status: 403 });
        const object = this.#workspaceObject(route.org, route.workspaceId);
        const state = await object.read(route.org, route.workspaceId);
        if (route.operation === 'GET:config') return Response.json(state.config);
        if (route.operation === 'PUT:config') {
          const config: unknown = await readJson();
          if (
            !config ||
            typeof config !== 'object' ||
            Array.isArray(config) ||
            Object.entries(config).some(
              ([key, value]) =>
                !['web', 'native'].includes(key) ||
                !value ||
                typeof value !== 'object' ||
                Array.isArray(value) ||
                Object.entries(value).some(
                  ([field, id]) =>
                    (field !== 'template' && !(key === 'web' && field === 'backdrop')) ||
                    typeof id !== 'string' ||
                    !id ||
                    id.length > 256,
                ),
            )
          )
            return new Response('invalid template config', { status: 400 });
          await object.configure(route.org, route.workspaceId, config);
          return Response.json({ ok: true });
        }
        const manifests = await this.#capabilities.refresh(roster);
        if (route.operation === 'GET:consents')
          return Response.json({
            consents: state.consents,
            candidates: consentCandidates({
              roster,
              manifests,
              consents: state.consents,
              workspaceId: route.workspaceId,
              owner,
              now: Date.now(),
            }),
          });
        if (route.operation === 'DELETE:consents') {
          const parts = new URL(request.url).pathname.split('/');
          if (parts.length !== 8) return new Response('invalid consent target', { status: 400 });
          await object.revoke(
            route.org,
            route.workspaceId,
            decodeURIComponent(parts[6]!),
            decodeURIComponent(parts[7]!),
          );
          return Response.json({ ok: true });
        }
        const input = (await readJson()) as { providerHostId?: string; packageName?: string; grants?: unknown };
        const authority = await home.federationAuthority({
          ...caller.principal,
          org: route.org,
          deviceKeyId: caller.device.keyId,
        });
        if (!authority) return new Response('device unavailable', { status: 403 });
        const now = Date.now();
        const manifest = typeof input.providerHostId === 'string' ? manifests.get(input.providerHostId) : undefined;
        const pkg = manifest?.packages.find((pkg) => pkg.name === input.packageName);
        if (
          !manifest ||
          now > manifest.expiresAt - 30_000 ||
          !pkg ||
          !Array.isArray(input.grants) ||
          (input.grants.length !== 2 &&
            !(pkg.name === EXECUTION_PACKAGE && (input.grants.length === 1 || input.grants.length === 3)))
        )
          return new Response('invalid consent', { status: 400 });
        const grants = input.grants as FederationEnvelope<'po/grant/v1'>[];
        if (
          grants.some((envelope) => {
            const g = envelope?.payload;
            return (
              !g ||
              !verifyEnvelope(authority.devicePublicKey, 'po/grant/v1', envelope, now, workerWebSecurityCrypto) ||
              g.issuer !== owner.issuer ||
              g.subject !== owner.subject ||
              g.deviceKeyId !== caller.device.keyId ||
              g.workspaceId !== route.workspaceId ||
              g.targetHostId !== input.providerHostId ||
              g.callingHostId !== (this.env.PO_CLOUD_HOST_ID ?? 'po-cloud') ||
              g.networkId !== route.org ||
              g.redelegable !== false ||
              (g.revocationEpoch ?? 0) !== authority.revocationEpoch ||
              typeof g.grantId !== 'string' ||
              !g.grantId ||
              !Number.isSafeInteger(g.notBefore) ||
              now < g.notBefore ||
              !g.constraints ||
              typeof g.constraints !== 'object' ||
              Array.isArray(g.constraints) ||
              !Object.values(g.constraints).every(
                (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value),
              )
            );
          })
        )
          return new Response('invalid consent', { status: 400 });
        const consent: FederationProviderConsent = {
          workspaceId: route.workspaceId,
          providerHostId: manifest.hostId,
          packageName: pkg.name,
          owner,
          grants,
          createdAt: now,
          expiresAt: Math.min(...grants.map(({ payload }) => payload.expiresAt)),
        };
        if (
          pkg.name === EXECUTION_PACKAGE &&
          grants.some(
            ({ payload }) =>
              Array.isArray(payload.operations) &&
              payload.operations.some((name) => name === 'directory.discover' || String(name).startsWith('execution.')),
          )
        ) {
          const { sessionId, parentGeneration } = grants[0]!.payload.constraints;
          if (typeof sessionId !== 'string' || typeof parentGeneration !== 'number')
            return new Response('invalid consent', { status: 400 });
          const source = { org: route.org, workspaceId: route.workspaceId, sessionId, parentGeneration };
          if (
            !(await this.#executionTransport(source, grants.length === 1).accepts(consent)) ||
            (grants.length === 3 && !(await this.#executionTransport(source, true).accepts(consent)))
          )
            return new Response('invalid consent', { status: 400 });
        } else {
          const validated = validateConsentGrants(
            grants.map((grant) => grant.payload),
            { packageName: pkg.name, allowlist: pkg.operations.find((op) => op.scope === 'workspace')?.names ?? [] },
          );
          if (!validated.ok) return new Response('invalid consent', { status: 400 });
        }
        await object.consent(route.org, route.workspaceId, consent);
        return Response.json({ consent }, { status: 201 });
      }
      if (route.operation.startsWith('POST:calendar.workspace.')) {
        // ponytail: Cloud C8 is owner-only until Cloud has a verified C4 plus permits provider boundary.
        // Cloud returns only its own PartialResult; provider fanout remains on Node workspace homes.
        await this.#syncRoster(caller.principal.subject, route.org, false);
        const hostId = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
        const owner = this.#network.roster(route.org).hosts.find((host) => host.hostId === hostId)?.owner;
        if (
          !owner ||
          owner.issuer !== caller.principal.issuer ||
          owner.subject !== caller.principal.subject ||
          caller.via ||
          (await home.orgRole(caller.principal.subject, route.org)) !== 'owner'
        )
          return new Response('owner required', { status: 403 });
        const body: unknown = await readJson();
        if (!body || typeof body !== 'object' || Array.isArray(body))
          return new Response('invalid calendar input', { status: 400 });
        const value = body as Record<string, unknown>;
        const operation = route.operation.slice(
          'POST:calendar.workspace.'.length,
        ) as import('@agimon-ai/po-core').CalendarFederationOperation;
        if (['create', 'update', 'action'].includes(operation) && value.destinationHostId !== hostId)
          return new Response('Calendar writes require this destinationHostId', { status: 400 });
        const input = value.input;
        if (!input || typeof input !== 'object' || Array.isArray(input))
          return new Response('invalid calendar input', { status: 400 });
        const data = input as Record<string, unknown>;
        const normalized = operation === 'create' ? data.event : operation === 'list' ? (data.query ?? {}) : data;
        try {
          const result = await (
            await this.#calendarAuthority(route.org)
          ).federated(operation, { level: 'workspace', workspaceId: route.workspaceId }, normalized);
          const collection = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
          return Response.json([
            {
              hostId,
              fetchedAt: Date.now(),
              status: 'ok',
              items: Array.isArray(result)
                ? result
                : Array.isArray(collection.events)
                  ? collection.events
                  : Array.isArray(collection.occurrences)
                    ? collection.occurrences
                    : result === undefined
                      ? []
                      : [result],
            },
          ]);
        } catch (error) {
          const status =
            error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
              ? error.status
              : 500;
          return Response.json({ error: 'Calendar request refused' }, { status });
        }
      }
      if (space || route.operation.endsWith(':scaffolds')) {
        // Only the admitted organization selects the owner. Never forward caller-supplied scope headers.
        const forwarded = new Request(request.url, {
          method: request.method,
          headers: {
            [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
            [PO_API_CALLER_DEVICE_ID_HEADER]: 'po-cloud',
            [PO_API_CALLER_STEP_UP_HEADER]: 'not-required',
            [PO_API_CALLER_FEDERATION_HEADER]: JSON.stringify({
              principal: caller.principal,
              org: caller.org,
              device: { keyId: caller.device.keyId },
            }),
            ...(space
              ? Object.fromEntries(
                  [
                    'content-type',
                    'content-length',
                    'x-create-only',
                    'x-expected-sha256',
                    'range',
                    'if-match',
                    'if-range',
                  ].flatMap((name) => {
                    const value = request.headers.get(name);
                    return value === null ? [] : [[name, value]];
                  }),
                )
              : { 'content-type': 'application/json' }),
          },
          ...(bodyless ? {} : { body: stagedBody ? await stagedBody.openStream() : (signed?.rawBody ?? request.body) }),
        });
        const owner = this.env.PO_OWNER.get(this.env.PO_OWNER.idFromName('org:' + caller.org));
        await owner.bindOwnerOrg(caller.org);
        return await owner.fetch(forwarded);
      }
      if (route.operation.endsWith(':calendar')) {
        // Every org member manages the org's Calendar, org-wide events included (the person's decision).
        const url = new URL(request.url);
        url.pathname = url.pathname.slice(CALENDAR_ROUTES.length) || '/';
        const calendar = await this.#calendarAuthority(caller.org);
        await calendar.refresh();
        this.#calendarApi ??= Promise.resolve(
          calendar.root.api.start({ scope: 'host', onNotice: (message) => this.#calendarError(message) }),
        );
        return (await this.#calendarApi).fetch(forwardJson(url));
      }
      if (route.operation.endsWith(':vault')) {
        // Members see the names; only owners and admins add, replace, remove or move.
        const role = await home.orgRole(caller.principal.subject, caller.org);
        const canManage = role === 'owner' || role === 'admin';
        if (!role || (request.method !== 'GET' && !canManage)) return new Response('forbidden', { status: 403 });
        const url = new URL(request.url);
        url.pathname = url.pathname.slice(VAULT_ROUTES.length);
        const secret = url.pathname === '/entries/secret';
        if (secret && role !== 'owner') return new Response('forbidden', { status: 403 });
        const account = createAccountVault((operation, input) =>
          vaultRequest(
            {
              ...this.#vault(caller.org),
              caller: JSON.stringify(['settings', caller.principal.subject]),
              canCommit: secret
                ? async () => (await home.orgRole(caller.principal.subject, caller.org)) === 'owner'
                : undefined,
            },
            operation,
            input,
          ),
        );
        return (
          (await serveVaultSettings(
            { account, cloud: { owner: 'org', canManage, isOwner: role === 'owner' } },
            forwardJson(url),
          )) ?? new Response('not found', { status: 404 })
        );
      }
      if (route.operation.endsWith(':providers')) {
        const url = new URL(request.url);
        url.pathname = url.pathname.slice(PROVIDER_ROUTES.length);
        // Members see which providers and models the org has; only owners and admins change them.
        const read =
          request.method === 'GET' &&
          [
            '/providers',
            '/models',
            '/default-model',
            '/default-thinking',
            '/default-tier',
            '/pinned-models',
            '/model-tiers',
            '/model-health',
          ].includes(url.pathname);
        if (!read) {
          const role = await home.orgRole(caller.principal.subject, caller.org);
          if (role !== 'owner' && role !== 'admin') return new Response('forbidden', { status: 403 });
        }
        const { routes } = await this.#providerOwner(caller.org);
        const forwarded = forwardJson(url);
        if (!read && (url.pathname === '/model-tiers' || url.pathname === '/model-health')) {
          const headers = new Headers(forwarded.headers);
          for (const header of PO_API_CALLER_HEADERS) headers.delete(header);
          headers.set(PO_API_CALLER_LOCALITY_HEADER, 'local');
          headers.set(PO_API_CALLER_STEP_UP_HEADER, 'not-required');
          return await routes.fetch(new Request(forwarded, { headers }));
        }
        return await routes.fetch(forwarded);
      }
      // The single-key form older clients use: the key goes to the org owner as PO_DEFAULT_PROVIDER's.
      if (route.operation === 'DELETE:provider-key') {
        const role = await home.orgRole(caller.principal.subject, caller.org);
        if (role !== 'owner' && role !== 'admin') return new Response('forbidden', { status: 403 });
        if (this.env.PO_DEFAULT_PROVIDER)
          await (await this.#providerOwner(caller.org)).owner.authRuntime.logout(this.env.PO_DEFAULT_PROVIDER);
        return new Response(null, { status: 204 });
      }
      if (route.operation === 'POST:provider-key') {
        const role = await home.orgRole(caller.principal.subject, caller.org);
        if (role !== 'owner' && role !== 'admin') return new Response('forbidden', { status: 403 });
        const input: unknown = await readJson();
        if (
          !input ||
          typeof input !== 'object' ||
          !('apiKey' in input) ||
          typeof input.apiKey !== 'string' ||
          !input.apiKey ||
          input.apiKey.length > 16_384
        )
          return new Response('invalid key', { status: 400 });
        if (!(await importProviderKey(await this.#providerOwner(caller.org), this.env, input.apiKey)))
          return new Response('Add this key in Settings → Providers.', { status: 409 });
        this.#assertActive();
        return Response.json({ ok: true });
      }
      if (route.operation.endsWith(':mcp-servers')) {
        const role = await home.orgRole(caller.principal.subject, caller.org);
        if (role !== 'owner' && role !== 'admin') return new Response('forbidden', { status: 403 });
        return await this.#mcpServers(request, route, caller.org, readJson);
      }
      if (route.operation === 'POST:coordinators' || route.operation === 'POST:coordinator-home') {
        const body: unknown = await readJson();
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          ('workspaceId' in body && typeof body.workspaceId !== 'string')
        )
          return Response.json({ error: 'Expected an optional workspaceId.' }, { status: 400 });
        const workspaceId =
          route.operation === 'POST:coordinator-home'
            ? undefined
            : 'workspaceId' in body
              ? (body.workspaceId as string)
              : undefined;
        if (workspaceId && !(await home.isWorkspaceAllocatedToOrg(caller.principal.subject, caller.org, workspaceId)))
          return new Response('forbidden', { status: 403 });
        return this.#coordinatorMutation(async () => {
          let target = workspaceId ?? this.#homeWorkspace();
          let createdHome = false;
          if (target === undefined) {
            const allocation = await this.#provision(caller.principal.subject, caller.org, {
              name: 'Home',
              coordinatorHome: true,
            });
            if (allocation instanceof Response) return allocation;
            target = allocation.workspaceId;
            createdHome = allocation.created;
          }
          const incarnation = await this.sessionMember(caller.principal.issuer, caller.principal.subject, caller.org);
          if (
            incarnation === undefined ||
            (caller.orgIncarnation !== undefined && caller.orgIncarnation !== incarnation)
          )
            return new Response('membership changed', { status: 403 });
          const result = this.ctx.storage.transactionSync(() =>
            this.#ensureCoordinator(target, { ...caller.principal, org: caller.org, incarnation }),
          );
          if (createdHome) result.created = true;
          return Response.json(result, { status: result.created ? 201 : 200 });
        });
      }
      if (route.sessionId) {
        const id = route.sessionId;
        if (
          !this.ctx.storage.sql
            .exec('SELECT 1 FROM cloud_sessions WHERE workspace=? AND id=?', route.workspaceId, id)
            .toArray().length
        )
          return new Response('not found', { status: 404 });
        const target = this.#sessionObject(caller.org, route.workspaceId, id);
        if (route.operation.startsWith('chat.') || route.operation.endsWith(':session-access')) {
          const body = signed?.rawBody;
          const clean = new Request(request.url, {
            method: request.method,
            headers: { 'content-type': 'application/json' },
            body: request.method === 'GET' ? null : body,
          });
          const result = await target.sessionShareResult(clean, caller, route.workspaceId, id);
          return new Response(result.body, {
            status: result.status,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          });
        }
        const level = await target.sessionLevel(caller, route.workspaceId, id);
        if (level === 'none' || (level !== 'own' && route.operation !== 'GET:session'))
          return new Response('not found', { status: 404 });
      }
      if (route.operation === 'POST:session-role' && route.sessionId) {
        const body: unknown = await readJson();
        if (!body || typeof body !== 'object' || !('coordinator' in body) || typeof body.coordinator !== 'boolean')
          return Response.json({ error: 'Expected coordinator boolean.' }, { status: 400 });
        if ('assistant' in body && typeof body.assistant !== 'boolean')
          return Response.json({ error: 'Expected assistant boolean.' }, { status: 400 });
        const coordinator = body.coordinator;
        const assistant = coordinator || ('assistant' in body && body.assistant === true);
        return this.#coordinatorMutation(() =>
          this.#setCoordinatorRole(caller, route.workspaceId, route.sessionId!, coordinator, assistant),
        );
      }
      if (route.operation === 'POST:workspaces') {
        const body: unknown = await readJson();
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          ('name' in body && typeof body.name !== 'string') ||
          'root' in body
        )
          return new Response('cloud workspaces accept an optional name, not a local folder', { status: 400 });
        if (
          this.ctx.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM cloud_workspaces').one().count >=
          MAX_WORKSPACES
        )
          return new Response('workspace limit reached', { status: 429 });
        const allocation = await this.#provision(
          caller.principal.subject,
          caller.org,
          'name' in body && typeof body.name === 'string' ? { name: body.name.slice(0, 256) } : {},
        );
        if (allocation instanceof Response) return allocation;
        return Response.json({ workspace: this.#workspace(allocation.workspaceId) }, { status: 201 });
      }
      if (route.operation === 'GET:workspaces') {
        const allocations = await home.listOrgWorkspaces(caller.principal.subject, caller.org);
        return Response.json({ workspaces: allocations.map(({ workspaceId }) => this.#workspace(workspaceId)) });
      }
      if (route.operation === 'POST:sessions') {
        const body: unknown = await readJson();
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          ('name' in body && typeof body.name !== 'string')
        )
          return new Response('invalid session', { status: 400 });
        const id = crypto.randomUUID();
        const incarnation = await this.sessionMember(caller.principal.issuer, caller.principal.subject, caller.org);
        if (incarnation === undefined || (caller.orgIncarnation !== undefined && caller.orgIncarnation !== incarnation))
          return new Response('membership changed', { status: 403 });
        const name =
          body && typeof body === 'object' && 'name' in body && typeof body.name === 'string'
            ? body.name.slice(0, 256)
            : id;
        this.#assertActive();
        const since = new Date(Date.now() - 3_600_000).toISOString();
        const recent = this.ctx.storage.sql
          .exec<{ count: number }>('SELECT COUNT(*) AS count FROM cloud_sessions WHERE created > ?', since)
          .one().count;
        if (recent >= SESSION_CREATES_PER_HOUR) return new Response('too many new sessions', { status: 429 });
        const starter = {
          issuer: caller.principal.issuer,
          subject: caller.principal.subject,
          org: caller.org,
          incarnation,
        };
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            'INSERT INTO cloud_sessions (id,workspace,name,created) VALUES (?,?,?,?)',
            id,
            route.workspaceId,
            name,
            new Date().toISOString(),
          );
          this.ctx.storage.sql.exec(
            'INSERT INTO cloud_session_starters (session,starter) VALUES (?,?)',
            id,
            JSON.stringify(starter),
          );
        });
        return Response.json({ sessionId: id }, { status: 201 });
      }
      if (route.operation === 'GET:sessions') {
        const sessions = [];
        for (const row of this.ctx.storage.sql.exec(SESSION_SUMMARY_SQL, route.workspaceId).toArray()) {
          const id = row.id;
          if (typeof id !== 'string' || !id) continue;
          const level = await this.#sessionObject(caller.org, route.workspaceId, id).sessionLevel(
            caller,
            route.workspaceId,
            id,
          );
          if (level !== 'none') sessions.push(this.#sessionSummary(row, route.workspaceId));
        }
        return Response.json({ sessions });
      }
      if (['GET:session', 'GET:receipt', 'POST:submit'].includes(route.operation) && route.sessionId) {
        const session = this.ctx.storage.sql
          .exec(SESSION_SUMMARY_SQL + ' AND s.id=?', route.workspaceId, route.sessionId)
          .toArray()[0];
        if (!session) return new Response('not found', { status: 404 });
        if (route.operation === 'GET:session' && !new URL(request.url).pathname.endsWith('/ws'))
          return Response.json(this.#sessionSummary(session, route.workspaceId));
        const forwarded = route.operation === 'POST:submit' ? forwardJson(new URL(request.url)) : new Request(request);
        forwarded.headers.set(SESSION_ID_HEADER, route.sessionId);
        forwarded.headers.set('x-po-cloud-org', caller.org);
        forwarded.headers.set('x-po-cloud-member', caller.principal.subject);
        forwarded.headers.delete('x-po-cloud-incarnation');
        forwarded.headers.set('x-po-cloud-workspace', route.workspaceId);
        forwarded.headers.delete('authorization');
        forwarded.headers.delete('x-po-envelope');
        // The starter recorded at creation, never the person opening it now; any value the client sent is dropped.
        const starter = this.ctx.storage.sql
          .exec<{ starter: string }>('SELECT starter FROM cloud_session_starters WHERE session=?', route.sessionId)
          .toArray()[0]?.starter;
        if (starter) forwarded.headers.set(SESSION_STARTER_HEADER, starter);
        else forwarded.headers.delete(SESSION_STARTER_HEADER);
        return this.env.PO_SESSIONS.get(
          this.env.PO_SESSIONS.idFromName(`${caller.org}/${route.workspaceId}/${route.sessionId}`),
        ).fetch(forwarded);
      }
      if (route.operation === 'DELETE:session' && route.sessionId) {
        const sessionId = route.sessionId;
        return this.#coordinatorMutation(async () => {
          const exists = this.ctx.storage.sql
            .exec('SELECT id FROM cloud_sessions WHERE id=? AND workspace=?', sessionId, route.workspaceId)
            .toArray().length;
          if (!exists) return new Response('not found', { status: 404 });
          await this.#sessionObject(caller.org, route.workspaceId, sessionId).purgeTenantSession(
            caller.org,
            route.workspaceId,
            sessionId,
          );
          // Directory deletion must still scrub a revoked starter's history.
          this.#auditAuthority(caller.org).purgeDirectorySession(route.workspaceId, sessionId);
          // Delete the row only after the purge succeeds, so a retry can still find the session.
          this.ctx.storage.sql.exec('DELETE FROM cloud_coordinator_roles WHERE session=?', sessionId);
          this.ctx.storage.sql.exec('DELETE FROM cloud_assistant_roles WHERE session=?', sessionId);
          this.ctx.storage.sql.exec('DELETE FROM cloud_session_starters WHERE session=?', sessionId);
          this.ctx.storage.sql.exec(
            'DELETE FROM cloud_session_launches WHERE session=? OR owner=?',
            sessionId,
            sessionId,
          );
          this.ctx.storage.sql.exec(`DELETE FROM ${NETWORK_ATTENTION_TABLE} WHERE session=?`, sessionId);
          this.ctx.storage.sql.exec(
            'DELETE FROM cloud_sessions WHERE id=? AND workspace=?',
            sessionId,
            route.workspaceId,
          );
          return new Response(null, { status: 204 });
        });
      }
      return new Response('not found', { status: 404 });
    } catch (error) {
      // Log only the error class and route: provider key bodies must never reach logs or error replies.
      this.#logger.warn(
        `[po-network] ${route.operation} refused: ${error instanceof Error ? error.name : typeof error}`,
      );
      return new Response('cloud request refused', { status: 403 });
    } finally {
      await stagedBody?.cleanup();
    }
  }

  async sessionMember(issuer: string, subject: string, org: string): Promise<number | undefined> {
    if (!issuer || issuer !== this.env.PO_IDENTITY_ISSUER) return undefined;
    this.#assertActive();
    return identityStub(this.env).sessionIncarnation(subject, org);
  }

  /** Launch admission belongs to the host that owns the cookie and workspace directory. */
  protected async browserLaunchOwner(cookie: string, org: string, workspaceId: string): Promise<string | Response> {
    const subject = await this.#sessionSubject(cookie);
    if (!subject) return new Response('unauthorized', { status: 401 });
    const home = identityStub(this.env);
    if (
      !(await home.isWorkspaceAllocatedToOrg(subject, org, workspaceId)) ||
      (await home.orgRole(subject, org)) !== 'owner'
    )
      return new Response('forbidden', { status: 403 });
    return subject;
  }

  /** Cookie admission for the routes cloudRoute allows. Membership is checked on every request. */
  async #sessionCaller(request: Request, route: CloudRoute): Promise<FederationCaller | Response> {
    const issuer = this.env.PO_IDENTITY_ISSUER;
    const origin = request.headers.get('origin');
    if (!issuer || new URL(request.url).protocol !== 'https:') return new Response('forbidden', { status: 403 });
    // Proxies and native clients send no Origin, or the issuer's. Any other Origin is a cross-site page.
    if (origin && origin !== issuer && !origin.startsWith('po://')) return new Response('forbidden', { status: 403 });
    const cookie = request.headers.get('cookie') ?? '';
    if (route.operation === 'POST:local-launch') {
      if (!route.workspaceId) return new Response('forbidden', { status: 403 });
      const subject = await this.browserLaunchOwner(cookie, route.org, route.workspaceId);
      if (subject instanceof Response) return subject;
      return { principal: { issuer, subject }, org: route.org, device: { keyId: 'session' } };
    }
    const subject = await this.#sessionSubject(cookie);
    if (!subject) return new Response('unauthorized', { status: 401 });
    const home = identityStub(this.env);
    const allowed = route.workspaceId
      ? await home.isWorkspaceAllocatedToOrg(subject, route.org, route.workspaceId)
      : Boolean(await home.orgRole(subject, route.org));
    if (!allowed) return new Response('forbidden', { status: 403 });
    return { principal: { issuer, subject }, org: route.org, device: { keyId: 'session' } };
  }

  async #sessionSubject(cookie: string): Promise<string | undefined> {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(cookie));
    const cacheKey = btoa(String.fromCharCode(...new Uint8Array(digest)));
    const now = Date.now();
    const cached = this.#sessionSubjects.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.subject;
    const response = await identityStub(this.env).fetch(
      new Request(`${this.env.PO_IDENTITY_ISSUER}/api/auth/get-session`, { headers: { cookie } }),
    );
    if (!response.ok) return undefined;
    const body = (await response.json()) as { user?: { id?: unknown } } | null;
    if (typeof body?.user?.id !== 'string') return undefined;
    // ponytail: unbounded growth is capped by clearing; an LRU is the upgrade if hit rates matter.
    if (this.#sessionSubjects.size >= 1_000) this.#sessionSubjects.clear();
    this.#sessionSubjects.set(cacheKey, { subject: body.user.id, expiresAt: now + SESSION_CACHE_MS });
    return body.user.id;
  }

  protected rosterNow(): number {
    return Date.now();
  }

  #syncRoster(subject: string, networkId: string, campaign = true, relayCache = false): Promise<void> {
    return this.#inLane(this.#rosterLane, async () => {
      this.#assertActive();
      const read = this.#rosterRead;
      const cached = this.#network.read<NetworkOperations['roster.apply']>('snapshot');
      const time = this.rosterNow();
      if (
        relayCache &&
        read?.networkId === networkId &&
        read.epoch === this.#network.roster(networkId).epoch &&
        time >= read.at &&
        time - read.at < FEDERATION_FRESHNESS.rosterRelayCache &&
        time - read.at < FEDERATION_FRESHNESS.roster &&
        cached &&
        cached.payload.deletedAt === undefined &&
        time + FEDERATION_FRESHNESS.clockSkew < cached.payload.expiresAt
      )
        return;
      this.#rosterRead = undefined;
      const home = identityStub(this.env);
      const hostId = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
      const publicKey = this.#network.publicKey();
      let snapshot;
      try {
        const origin = this.env.PO_IDENTITY_ISSUER;
        if (!origin) throw new Error('Cloud issuer unavailable');
        snapshot = await home.registerCloudRosterHost(subject, networkId, { hostId, publicKey, endpoints: [origin] });
      } catch (error) {
        const deleted = await home.networkRoster(subject, networkId);
        const issuerKey = await home.rosterIssuerPublicKey();
        if (
          deleted.payload.deletedAt !== undefined &&
          verifyEnvelope(issuerKey, 'po/roster/v1', deleted, Date.now(), workerWebSecurityCrypto)
        ) {
          await this.purgePersonalOrg(networkId);
        }
        throw error;
      }
      const [issuerPublicKey, pins] = await Promise.all([
        home.rosterIssuerPublicKey(),
        home.rosterPins(subject, networkId),
      ]);
      this.#assertActive();
      const current = this.#network.roster(networkId);
      if (snapshot.payload.epoch < current.epoch) throw new Error('Roster rollback');
      if (
        !this.#network.apply(
          networkId,
          snapshot,
          {
            issuerPublicKey,
            cloud: { hostId, issuer: this.env.PO_IDENTITY_ISSUER!, origin: this.env.PO_IDENTITY_ISSUER! },
            pinnedDevice: () => undefined,
            memberDevice: (host, person, keyId) =>
              pins.find(
                (pin) =>
                  pin.hostId === host &&
                  pin.issuer === person.issuer &&
                  pin.subject === person.subject &&
                  pin.keyId === keyId,
              )?.publicKey,
          },
          Date.now(),
          true,
        )
      )
        throw new Error('Invalid roster');
      if (!this.#network.read('election')) this.#network.adoptGenesis(networkId, snapshot, issuerPublicKey, Date.now());
      const anchor = this.#network.read<NetworkOperations['roster.apply']>('configuration-anchor');
      this.#anchorConflict =
        !!this.#network.read('election') &&
        !verifiedGenesis(anchor, snapshot.payload, issuerPublicKey, Date.now(), workerWebSecurityCrypto);
      if (this.#anchorConflict) this.#network.write('bootstrap-pending', true);
      this.#rosterRead = { networkId, at: this.rosterNow(), epoch: snapshot.payload.epoch };
      if (campaign && (await this.#readyToVote(networkId))) await this.#elect(networkId);
      await this.#capabilities.publish(this.#network.roster(networkId));
      await this.#scheduleRelayAlarm();
      for (const socket of this.ctx.getWebSockets()) {
        const attachment = relayAttachment(socket);
        if (!attachment || !this.#currentSocket(attachment)) {
          this.#closeCloudRelay(socket);
          socket.close(1008, 'Roster changed');
        }
      }
    });
  }

  /** Members read the issuer's unsigned filtered view; host-proof callers keep the full signed snapshot. */
  async #memberRoster(subject: string, networkId: string) {
    const snapshot = this.#network.read<NetworkOperations['roster.apply']>('snapshot');
    return snapshot ? identityStub(this.env).memberRosterView(subject, networkId, snapshot) : snapshot;
  }

  async #routeNetwork(networkId: string, subject: string, operation: string, input: unknown, callerHost?: string) {
    const member = async () =>
      callerHost
        ? this.#network
            .roster(networkId)
            .hosts.some(
              (host) =>
                host.hostId === callerHost &&
                (['roster.read', 'configuration.history', 'configuration.genesis'].includes(operation) ||
                  committedVoters(this.#network.election(networkId)).includes(host.hostId)),
            )
        : Boolean(await identityStub(this.env).orgRole(subject, networkId));
    const cloudHost = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
    const directoryMember = async () =>
      !!callerHost &&
      this.#network.roster(networkId).hosts.some((host) => host.hostId === callerHost) &&
      this.#network.gatewayActive(networkId, cloudHost, Date.now());
    if (
      !this.#network.read('election') &&
      ((operation.startsWith('configuration.') && operation !== 'configuration.genesis') ||
        operation.startsWith('coordinator.'))
    )
      throw new Error('Configuration unavailable');
    const router = createNetworkRouter({
      'directory.publish': {
        validate: (value: unknown): value is NetworkOperations['directory.publish'] =>
          !!value &&
          typeof value === 'object' &&
          'tag' in value &&
          value.tag === 'po/capabilities/v1' &&
          'payload' in value,
        authorize: async (value) => (await directoryMember()) && value.payload?.hostId === callerHost,
        handle: async (value) =>
          (await this.#capabilities.directory()).publish(value, this.#network.roster(networkId), Date.now()),
      },
      'directory.read': {
        validate: (value: unknown): value is NetworkOperations['directory.read'] =>
          !!value && typeof value === 'object' && 'networkId' in value && value.networkId === networkId,
        authorize: directoryMember,
        handle: async () => (await this.#capabilities.directory()).read(this.#network.roster(networkId), Date.now()),
      },
      'roster.read': {
        validate: (value: unknown): value is NetworkOperations['roster.read'] =>
          !!value && typeof value === 'object' && 'networkId' in value && value.networkId === networkId,
        authorize: member,
        handle: async () => (callerHost ? this.#network.read('snapshot') : this.#memberRoster(subject, networkId)),
      },
      'roster.apply': {
        validate: (value: unknown): value is NetworkOperations['roster.apply'] =>
          !!value && typeof value === 'object' && 'tag' in value && value.tag === 'po/roster/v1' && 'payload' in value,
        authorize: member,
        handle: async (envelope) => {
          this.#rosterRead = undefined;
          return this.#inLane(this.#rosterLane, async () => {
            const home = identityStub(this.env);
            const [issuerPublicKey, pins] = await Promise.all([
              home.rosterIssuerPublicKey(),
              home.rosterPins(subject, networkId),
            ]);
            this.#assertActive();
            if (
              !this.#network.apply(
                networkId,
                envelope,
                {
                  issuerPublicKey,
                  cloud: {
                    hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
                    issuer: this.env.PO_IDENTITY_ISSUER!,
                    origin: this.env.PO_IDENTITY_ISSUER!,
                  },
                  pinnedDevice: () => undefined,
                  memberDevice: (host, person, keyId) =>
                    pins.find(
                      (pin) =>
                        pin.hostId === host &&
                        pin.issuer === person.issuer &&
                        pin.subject === person.subject &&
                        pin.keyId === keyId,
                    )?.publicKey,
                },
                Date.now(),
              )
            )
              throw new Error('Roster refused');
            return callerHost ? this.#network.read('snapshot') : this.#memberRoster(subject, networkId);
          });
        },
      },
      'configuration.promise': {
        validate: configurationValidators['configuration.promise'],
        authorize: async () => !!callerHost && !this.#network.read('bootstrap-pending') && (await member()),
        handle: async (value) => {
          const result = await this.#configurationFor(networkId).promise(value);
          await this.#scheduleRelayAlarm();
          return result;
        },
      },
      'configuration.accept': {
        validate: configurationValidators['configuration.accept'],
        authorize: async () => !!callerHost && !this.#network.read('bootstrap-pending') && (await member()),
        handle: async (value) => {
          const result = await this.#configurationFor(networkId).accept(value);
          await this.#scheduleRelayAlarm();
          return result;
        },
      },
      'configuration.activate': {
        validate: configurationValidators['configuration.activate'],
        authorize: async () => !!callerHost && !this.#network.read('bootstrap-pending') && (await member()),
        handle: async (value) => {
          const result = await this.#configurationFor(networkId).activate(value);
          await this.#scheduleRelayAlarm();
          return result;
        },
      },
      'configuration.genesis': {
        validate: configurationValidators['configuration.genesis'],
        authorize: async (value) => !!callerHost && value.network === networkId && (await member()),
        handle: async () => (!this.#anchorConflict ? (this.#network.read('configuration-anchor') ?? null) : null),
      },
      'configuration.history': {
        validate: configurationValidators['configuration.history'],
        authorize: async () => !!callerHost && !this.#anchorConflict && (await member()),
        handle: async (value) => {
          const result = await this.#configurationFor(networkId).history(value);
          await this.#scheduleRelayAlarm();
          return result;
        },
      },
      'coordinator.vote': {
        validate: isProposal,
        authorize: async () => !this.#network.read('bootstrap-pending') && (await member()),
        handle: async (proposal) => {
          if (
            !committedVoters(this.#network.election(networkId)).includes(proposal.candidate) ||
            !this.#network.trustedKey(networkId, proposal.candidate)
          )
            throw new Error('Candidate removed');
          const vote = await this.#network.transact(networkId, (state) =>
            grantVote(state, cloudHost, proposal, this.electionNow(), CLOUD_ELECTION_TIMING),
          );
          return vote ? this.#network.signVote(vote) : null;
        },
      },
      'coordinator.lease': {
        validate: isLease,
        authorize: member,
        handle: async (lease) => {
          if (this.#network.read('bootstrap-pending')) return false;
          const accepted = this.#network.acceptLease(networkId, lease.candidate, lease, this.electionNow());
          if (accepted) await this.#capabilities.publish(this.#network.roster(networkId));
          return accepted;
        },
      },
      'coordinator.mutate': {
        validate: (value: unknown): value is NetworkOperations['coordinator.mutate'] =>
          !!value &&
          typeof value === 'object' &&
          'lease' in value &&
          isLease(value.lease) &&
          'operation' in value &&
          value.operation === 'directory.put' &&
          'input' in value &&
          typeof value.input === 'object' &&
          value.input !== null &&
          'hostId' in value.input &&
          typeof value.input.hostId === 'string' &&
          'manifest' in value.input &&
          typeof value.input.manifest === 'string' &&
          value.input.manifest.length <= 65_536,
        authorize: async (value) =>
          (await member()) &&
          this.#network
            .roster(networkId)
            .hosts.some((host) => host.hostId === value.lease.candidate && host.owner.subject === subject),
        handle: async (value) =>
          this.#network.mutate(networkId, value.lease, this.electionNow(), () =>
            this.#network.write(`directory:${(value.input as { hostId: string }).hostId}`, value.input),
          ),
      },
    });
    return router(operation, input);
  }

  async #readyToVote(networkId: string): Promise<boolean> {
    if (!this.#network.read('election') || !this.#network.read('configuration-anchor') || this.#anchorConflict)
      return false;
    if (!this.#network.read('bootstrap-pending')) return true;
    const voters = committedVoters(this.#network.election(networkId));
    const self = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
    if (voters.length === 1 && voters[0] === self) {
      this.#network.write('bootstrap-pending', false);
      return true;
    }
    for (const peer of voters) {
      if (peer !== self && (await this.#configurationFor(networkId).catchUp(peer)) && !this.#anchorConflict) {
        this.#network.write('bootstrap-pending', false);
        return true;
      }
    }
    return false;
  }

  #configurationFor(networkId: string): ConfigurationService {
    return (this.#configuration ??= createConfigurationService({
      network: networkId,
      hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
      storage: this.#network,
      timing: CLOUD_ELECTION_TIMING,
      now: () => this.electionNow(),
      trustedKey: (hostId) => this.#network.trustedKey(networkId, hostId),
      sign: async (tag, fields) => this.#network.signBytes(attestationBytes(tag, fields)),
      verify: async (key, _tag, bytes, signature) => this.#network.verifyBytes(key, bytes, signature),
      verifyOwner: async (change, authorization) => {
        const owner = this.#network.roster(networkId).members.find((member) => member.role === 'owner')?.principal;
        if (!owner || change.network !== networkId) return false;
        const pins = await identityStub(this.env).rosterPins(owner.subject, networkId);
        return pins.some(
          (pin) =>
            pin.keyId !== 'issuer-roster' &&
            pin.issuer === owner.issuer &&
            pin.subject === owner.subject &&
            verifyDeviceSignature(
              pin.publicKey,
              'po/roster/v1',
              voterChangeFields(change).map(String),
              authorization,
              workerWebSecurityCrypto,
            ),
        );
      },
      send: (hostId, operation, input) => this.peerRequest(networkId, hostId, operation, input),
      activated: async () => {
        this.ctx.storage.sql.exec('DELETE FROM cloud_network_state WHERE name=?', 'gateway-lease');
        for (const socket of this.ctx.getWebSockets()) {
          this.#closeCloudRelay(socket);
          socket.close(1008, 'Configuration changed');
        }
        // Recreate publication cache so the same gateway in a new epoch is republished.
        this.#capabilities = new CloudCapabilities(
          this.#network,
          this.ctx.storage,
          this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
          this.env.PO_MESH_SAME_OWNER_EXECUTION === 'on',
          this.env.PO_MESH_CALLER_FILTERED_DISCOVERY === 'on',
        );
        await this.#capabilities.publish(this.#network.roster(networkId));
        await this.#elect(networkId);
      },
    }));
  }

  protected async peerRequest(
    networkId: string,
    hostId: string,
    operation: keyof ConfigurationOperations | 'coordinator.vote' | 'coordinator.lease' | 'directory.discover',
    input: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const host = this.#network.roster(networkId).hosts.find((entry) => entry.hostId === hostId);
    if (!host || !this.#network.trustedKey(networkId, hostId)) return undefined;
    if (hostId === (this.env.PO_CLOUD_HOST_ID ?? 'po-cloud'))
      return this.#routeNetwork(networkId, host.owner.subject, operation, input, hostId);
    const path = `/api/networks/${networkId}/network/${operation}`;
    const body = JSON.stringify(input);
    for (const endpoint of host.endpoints) {
      try {
        const url = new URL(path, endpoint);
        if (url.protocol !== 'https:') continue;
        const now = Date.now();
        const proof = this.#network.signHostRequest({
          networkId,
          hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
          destination: hostId,
          method: 'POST',
          path,
          bodyHash: federationDigest(body, workerWebSecurityCrypto),
          nonce: crypto.randomUUID(),
          issuedAt: now,
          expiresAt: now + 60_000,
        });
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-po-host-proof': JSON.stringify(proof) },
          body,
          redirect: 'error',
          signal: signal ?? AbortSignal.timeout(5000),
        });
        if (response.ok) return response.json();
      } catch (error) {
        this.#logger.warn('network.peer.endpoint-unavailable', error instanceof Error ? error.name : typeof error);
        // Unavailable peer: try the next authenticated endpoint, otherwise no quorum.
        continue;
      }
    }
    return undefined;
  }

  async #elect(networkId: string): Promise<void> {
    const hostId = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
    const election = this.#network.election(networkId);
    const voters = committedVoters(election);
    const now = this.electionNow();
    if (
      this.#network.read('bootstrap-pending') ||
      !voters.includes(hostId) ||
      !this.#network.trustedKey(networkId, hostId) ||
      this.#network.gatewayActive(networkId, hostId, now) ||
      (election.grant && now < election.grant.expiresAt + CLOUD_ELECTION_TIMING.maxClockSkewMs)
    )
      return;
    const proposal = {
      network: networkId,
      epoch: committedEpoch(election),
      term: election.term + 1,
      candidate: hostId,
      priority: 0,
      issuedAt: now,
      expiresAt: now + CLOUD_ELECTION_TIMING.maxLeaseMs,
    };
    const own = await this.#network.transact(networkId, (state) =>
      grantVote(state, hostId, proposal, now, CLOUD_ELECTION_TIMING),
    );
    if (!own) return;
    const votes = [this.#network.signVote(own)];
    for (const peer of voters) {
      if (peer === hostId) continue;
      const vote = await this.peerRequest(networkId, peer, 'coordinator.vote', proposal);
      if (
        isLease({ ...proposal, votes: [vote] }) &&
        this.#network.verifyVote(networkId, vote as import('@agimon-ai/po-mesh').Vote)
      )
        votes.push(vote as import('@agimon-ai/po-mesh').Vote);
    }
    if (votes.length < quorum(election.roster)) return;
    const lease = { ...proposal, votes };
    if (!this.#network.acceptLease(networkId, hostId, lease, this.electionNow())) return;
    for (const peer of voters) if (peer !== hostId) await this.peerRequest(networkId, peer, 'coordinator.lease', lease);
    await this.#capabilities.publish(this.#network.roster(networkId));
  }

  readonly #cloudRelays = new WeakMap<WebSocket, ReturnType<typeof createCloudRelay>>();

  #closeCloudRelay(socket: WebSocket) {
    this.#cloudRelays.get(socket)?.close();
    this.#cloudRelays.delete(socket);
  }

  #cloudRelay(socket: WebSocket, attachment: RelayAttachment) {
    const { networkId, hostId: peerId } = attachment;
    const hostId = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
    const current = () =>
      this.env.PO_MESH_SEALED_RELAY_RPC === 'on' &&
      socket.readyState === WebSocket.OPEN &&
      attachment.admitted &&
      this.#currentSocket(attachment) &&
      this.#network.gatewayActive(networkId, hostId, Date.now());
    if (!current()) return;
    let endpoint = this.#cloudRelays.get(socket);
    if (!endpoint) {
      endpoint = createCloudRelay({
        networkId,
        hostId,
        peerId,
        storage: this.#network,
        current,
        send: (frame) => socket.send(JSON.stringify(frame)),
        dispatch: (request) => this.#fetch(request),
      });
      this.#cloudRelays.set(socket, endpoint);
    }
    return endpoint;
  }

  protected federationTransport(networkId: string, relayOnly = false) {
    return createCloudFederationTransport({
      relayOnly,
      networkId,
      hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
      storage: this.#network,
      dispatch: (request) => this.#fetch(request),
      relay: (peerId) => {
        for (const socket of this.ctx.getWebSockets(peerId)) {
          const attachment = relayAttachment(socket);
          if (attachment?.admitted && attachment.networkId === networkId && attachment.hostId === peerId) {
            const endpoint = this.#cloudRelay(socket, attachment);
            if (endpoint) return endpoint;
          }
        }
        return undefined;
      },
    });
  }

  #currentSocket(attachment: RelayAttachment): boolean {
    if (this.#purged()) return false;
    const roster = this.#network.roster(attachment.networkId);
    return (
      roster.networkId === attachment.networkId &&
      !roster.tombstones.includes(attachment.hostId) &&
      roster.epoch === attachment.epoch &&
      roster.hosts.some((host) => host.hostId === attachment.hostId && host.publicKey === attachment.publicKey)
    );
  }

  async #relay(request: Request, networkId: string): Promise<Response> {
    const url = new URL(request.url);
    const hostId = url.searchParams.get('hostId');
    if (
      url.protocol !== 'https:' ||
      request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
      !hostId ||
      hostId.length > 128
    )
      return new Response('relay refused', { status: 403 });
    const cached = this.#network.roster(networkId);
    const owner = cached.members.find((member) => member.role === 'owner');
    if (!owner) return new Response('relay unavailable', { status: 403 });
    await this.#syncRoster(owner.principal.subject, networkId, false);
    const roster = this.#network.roster(networkId);
    const host = roster.hosts.find((entry) => entry.hostId === hostId);
    if (!host || !this.#network.gatewayActive(networkId, this.env.PO_CLOUD_HOST_ID ?? 'po-cloud', Date.now()))
      return new Response('relay unavailable', { status: 403 });
    const existing = this.ctx.getWebSockets(hostId);
    if (existing.filter((socket) => !relayAttachment(socket)?.admitted).length >= 4)
      return new Response('relay busy', { status: 429 });
    const pair = new WebSocketPair();
    const challenge = [...crypto.getRandomValues(new Uint8Array(32))]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    const expiresAt = Date.now() + 30_000;
    // ponytail: hibernation tags are immutable. The hint is only an index, never authority.
    this.ctx.acceptWebSocket(pair[1], [hostId]);
    pair[1].serializeAttachment({
      v: 1,
      networkId,
      hostId,
      publicKey: host.publicKey,
      epoch: roster.epoch,
      challenge,
      expiresAt,
      admitted: false,
    } satisfies RelayAttachment);
    pair[1].send(JSON.stringify({ challenge, expiresAt }));
    await this.#scheduleRelayAlarm();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return edgeEvent(this.env, this.ctx, 'network', 'websocket', () => this.#webSocketMessage(socket, message));
  }

  async #webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (isPrivateRelaySocket(socket)) return this.#relayBroker().message(socket, message);
    try {
      const attachment = relayAttachment(socket);
      if (
        !attachment ||
        socket.readyState !== WebSocket.OPEN ||
        typeof message !== 'string' ||
        message.length > 1_048_576 ||
        encoder.encode(message).byteLength > 1_048_576
      )
        throw new Error('Bad frame');
      if (!attachment.admitted) {
        if (attachment.attempted || Date.now() >= attachment.expiresAt) throw new Error('Challenge consumed');
        socket.serializeAttachment({ ...attachment, attempted: true });
      }
      const owner = this.#network.roster(attachment.networkId).members.find((member) => member.role === 'owner');
      if (!owner) throw new Error('No owner');
      await this.#syncRoster(owner.principal.subject, attachment.networkId, false, true);
      if (
        socket.readyState !== WebSocket.OPEN ||
        !this.#currentSocket(attachment) ||
        !this.#network.gatewayActive(attachment.networkId, this.env.PO_CLOUD_HOST_ID ?? 'po-cloud', Date.now())
      )
        throw new Error('Relay inactive');
      const value = JSON.parse(message) as unknown;
      if (!attachment.admitted) {
        const envelope = value as import('@agimon-ai/po-web-security').SignedFederationEnvelope<
          {
            networkId: string;
            hostId: string;
            destination: string;
            method: string;
            path: string;
            nonce: string;
            issuedAt: number;
            expiresAt: number;
          },
          'po/host-request/v1'
        >;
        const proof = envelope?.payload;
        if (
          Date.now() >= attachment.expiresAt ||
          !proof ||
          !verifyHostProof(
            attachment.publicKey,
            envelope,
            {
              networkId: attachment.networkId,
              hostId: attachment.hostId,
              destination: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
              method: 'RELAY',
              path: `/api/networks/${attachment.networkId}/relay`,
              nonce: attachment.challenge,
            },
            Date.now(),
            workerWebSecurityCrypto,
          )
        )
          throw new Error('Bad host proof');
        socket.serializeAttachment({ ...attachment, attempted: true, admitted: true, challenge: '' });
        for (const old of this.ctx.getWebSockets(attachment.hostId))
          if (old !== socket && relayAttachment(old)?.admitted) {
            this.#closeCloudRelay(old);
            old.close(1000, 'Reconnected');
          }
        socket.send(JSON.stringify({ admitted: true, hostId: attachment.hostId }));
        return;
      }
      let delivery: Promise<void> | undefined;
      if (
        !forwardRelayTraffic(value, attachment.networkId, attachment.hostId, (destination, frame) => {
          if (destination === (this.env.PO_CLOUD_HOST_ID ?? 'po-cloud')) {
            delivery = this.#cloudRelay(socket, attachment)?.receive(frame);
            return true;
          }
          // A missing destination is a drop, not a malformed sender.
          for (const target of this.ctx.getWebSockets(destination)) {
            const admitted = relayAttachment(target);
            if (!admitted?.admitted || target.readyState !== WebSocket.OPEN) continue;
            if (
              admitted.networkId !== attachment.networkId ||
              admitted.hostId !== destination ||
              !this.#currentSocket(admitted)
            ) {
              this.#closeCloudRelay(target);
              target.close(1008, 'Roster changed');
              continue;
            }
            target.send(JSON.stringify(frame));
          }
          return true;
        })
      )
        throw new Error('Bad frame');
      await delivery;
    } catch (error) {
      this.#closeCloudRelay(socket);
      // The name only: the frame may carry a peer's data and must never reach logs.
      this.#logger.warn(`[po-network] relay frame refused: ${error instanceof Error ? error.name : typeof error}`);
      socket.close(1008, 'Relay refused');
    }
  }

  #relaySchedule: Promise<void> = Promise.resolve();

  #scheduleRelayAlarm(): Promise<void> {
    const update = this.#relaySchedule.then(() => this.#refreshRelayAlarm());
    // Return errors to the caller without poisoning subsequent refreshes.
    this.#relaySchedule = update.catch(() => undefined);
    return update;
  }

  async #refreshRelayAlarm(): Promise<void> {
    const calendarDue = await this.ctx.storage.get<number>('calendar-due');
    let electionDue: number | null = null;
    const deadlines = this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.OPEN)
      .map((socket) => relayAttachment(socket))
      .filter((value) => value && !value.admitted)
      .map((value) => value!.expiresAt);
    if (!this.#purged() && this.#network.read('roster')) {
      const lease = this.#network.read<{ expiresAt: number }>('gateway-lease');
      const interval =
        !this.#network.read('election') || this.#network.read('bootstrap-pending')
          ? 5_000
          : CLOUD_ELECTION_TIMING.maxLeaseMs / 2;
      const now = Date.now();
      electionDue = lease && lease.expiresAt > now ? Math.min(lease.expiresAt, now + interval) : now + interval;
    }
    const capabilityCheck = this.#capabilities.nextCheckAt();
    const purged = this.#purged();
    const oldest = this.ctx.storage.sql
      .exec<{ oldest: number | null }>('SELECT MIN(updated_at) AS oldest FROM cloud_role_transitions WHERE active=0')
      .one().oldest;
    await new DoDeadlines(this.ctx.storage).reconcile({
      retention: purged || oldest === null ? null : oldest + ROLE_RETENTION_MS,
      'socket-expiry': deadlines.length ? Math.min(...deadlines) : null,
      'workspace-sync': electionDue,
      calendar: purged || calendarDue === undefined ? null : Math.max(Date.now() + 1, calendarDue),
      recovery: purged || capabilityCheck === undefined ? null : Math.max(Date.now() + 1, capabilityCheck),
    });
  }

  override alarm(): Promise<void> {
    return edgeEvent(this.env, this.ctx, 'network', 'alarm', () => this.#alarm());
  }

  async #alarm(): Promise<void> {
    if (this.#relayBroker().owns()) return this.#relayBroker().alarm();
    if (!this.#purged()) {
      this.ctx.storage.sql.exec(
        `DELETE FROM cloud_role_transitions WHERE rowid IN (
          SELECT rowid FROM cloud_role_transitions WHERE active=0 AND updated_at<=? ORDER BY updated_at LIMIT 200
        )`,
        Date.now() - ROLE_RETENTION_MS,
      );
    }
    const [calendarDue, calendarOrg] = await Promise.all([
      this.ctx.storage.get<number>('calendar-due'),
      this.ctx.storage.get<string>('calendar-org'),
    ]);
    const deadlines = new DoDeadlines(this.ctx.storage);
    const due = await deadlines.due(Date.now());
    const purgeSlot = due.find(([name]) => name === 'purge');
    if (purgeSlot) {
      const org = this.ctx.storage.kv.get<string>('purge-org');
      if (org && new StoragePurge(this.ctx.storage, `org:${org}`).status()?.status !== 'complete')
        await this.purgePersonalOrg(org);
      await deadlines.clearIfGen('purge', purgeSlot[1].gen);
    }
    const audit = due.find(([name]) => name === 'audit-retention');
    if (audit && !this.#purged()) await scheduleAuditRetention(this.ctx.storage, audit[1].gen);
    const ledger = due.find(([name]) => name === 'ledger-reconcile');
    if (ledger) {
      const org = this.ctx.storage.kv.get<string>('storage-org');
      if (org && !this.#purged()) await this.#orgStorage(org).authority.recover();
      await deadlines.clearIfGen('ledger-reconcile', ledger[1].gen);
    }
    const worker = due.find(([name]) => name === 'calendar-worker');
    if (!this.#purged() && calendarOrg && (worker || (calendarDue !== undefined && calendarDue <= Date.now()))) {
      // A Calendar fault must not stop the relay's own deadlines below.
      try {
        await (await this.#calendarAuthority(calendarOrg)).alarm();
        if (worker) await deadlines.clearIfGen('calendar-worker', worker[1].gen);
      } catch (error) {
        this.#calendarError(error);
      }
    }
    if (!this.#purged()) {
      const roster = this.#network.read<import('@agimon-ai/po-mesh').NetworkRosterState>('roster');
      const owner = roster?.members.find((member) => member.role === 'owner');
      if (roster && owner) {
        await this.#syncRoster(owner.principal.subject, roster.networkId, false);
        if (!this.#network.read('election')) {
          const issuerPublicKey = await identityStub(this.env).rosterIssuerPublicKey();
          for (const peer of this.#network.roster(roster.networkId).hosts) {
            if (peer.hostId === (this.env.PO_CLOUD_HOST_ID ?? 'po-cloud')) continue;
            const anchor = await this.peerRequest(roster.networkId, peer.hostId, 'configuration.genesis', {
              network: roster.networkId,
            });
            if (this.#network.adoptGenesis(roster.networkId, anchor, issuerPublicKey, Date.now())) break;
          }
        }
        if (this.#network.read('election')) {
          if (await this.#readyToVote(roster.networkId)) {
            for (const peer of committedVoters(this.#network.election(roster.networkId))) {
              if (
                peer !== (this.env.PO_CLOUD_HOST_ID ?? 'po-cloud') &&
                (await this.#configurationFor(roster.networkId).catchUp(peer))
              )
                break;
            }
            await this.#configurationFor(roster.networkId).tick();
            await this.#elect(roster.networkId);
          }
        }
        await this.#capabilities.refresh(this.#network.roster(roster.networkId));
      }
    }
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = relayAttachment(socket);
      if (
        !attachment ||
        (!attachment.admitted && attachment.expiresAt <= Date.now()) ||
        !this.#network.gatewayActive(attachment.networkId, this.env.PO_CLOUD_HOST_ID ?? 'po-cloud', Date.now()) ||
        !this.#currentSocket(attachment)
      ) {
        this.#closeCloudRelay(socket);
        socket.close(1008, 'Relay expired');
      }
    }
    await this.#scheduleRelayAlarm();
  }

  override webSocketClose(socket: WebSocket, code: number): Promise<void> {
    return edgeEvent(this.env, this.ctx, 'network', 'websocket', () => this.#webSocketClose(socket, code));
  }

  async #webSocketClose(socket: WebSocket, code: number): Promise<void> {
    if (isPrivateRelaySocket(socket)) return this.#relayBroker().close(socket, code);
    this.#closeCloudRelay(socket);
    socket.close(code === 1005 ? 1000 : code);
    await this.#scheduleRelayAlarm();
  }

  override webSocketError(socket: WebSocket): void {
    edgeSocketCallback(this.env, this.ctx, 'network', () => this.#webSocketError(socket));
  }

  #webSocketError(socket: WebSocket): void {
    if (isPrivateRelaySocket(socket)) return this.#relayBroker().error(socket);
    this.#closeCloudRelay(socket);
    socket.close(1011, 'Relay error');
  }

  #coordinatorMutation<T>(action: () => Promise<T>): Promise<T> {
    return this.#inLane(this.#coordinatorLane, action);
  }

  #inLane<A>(lane: Semaphore.Semaphore, action: () => Promise<A>): Promise<A> {
    return Effect.runPromise(
      lane.withPermits(1)(Effect.tryPromise({ try: action, catch: (error) => error }).pipe(Effect.uninterruptible)),
    );
  }

  #homeWorkspace(): string | undefined {
    return this.ctx.storage.sql.exec<{ workspace: string }>('SELECT workspace FROM cloud_coordinator_home').toArray()[0]
      ?.workspace;
  }

  /** Caller owns the transaction, including the Home marker on initial delivery. */
  #ensureCoordinator(
    workspaceId: string,
    starter?: { issuer: string; subject: string; org: string; incarnation: number },
  ): { sessionId: string; created: boolean } {
    this.#assertActive();
    const existing = this.ctx.storage.sql
      .exec<{ session: string }>('SELECT session FROM cloud_coordinator_roles WHERE workspace=?', workspaceId)
      .toArray()[0];
    if (existing) return { sessionId: existing.session, created: false };
    const workspace = this.ctx.storage.sql
      .exec<{ name: string }>('SELECT name FROM cloud_workspaces WHERE id=?', workspaceId)
      .toArray()[0];
    if (!workspace) throw new Error('Workspace not found.');
    const sessionId = crypto.randomUUID();
    const slug = workspaceSlug({ name: workspace.name, root: '' });
    const name = workspaceId === this.#homeWorkspace() ? 'Coordinator' : `Coordinator-${slug}`;
    this.ctx.storage.sql.exec(
      'INSERT INTO cloud_sessions (id,workspace,name,created) VALUES (?,?,?,?)',
      sessionId,
      workspaceId,
      name,
      new Date().toISOString(),
    );
    this.ctx.storage.sql.exec(
      'INSERT INTO cloud_coordinator_roles (session,workspace) VALUES (?,?)',
      sessionId,
      workspaceId,
    );
    if (starter)
      this.ctx.storage.sql.exec(
        'INSERT INTO cloud_session_starters (session,starter) VALUES (?,?)',
        sessionId,
        JSON.stringify(starter),
      );
    return { sessionId, created: true };
  }

  #sessionObject(org: string, workspaceId: string, sessionId: string) {
    return this.env.PO_SESSIONS.get(this.env.PO_SESSIONS.idFromName(`${org}/${workspaceId}/${sessionId}`));
  }

  #executionTransport(source: CloudExecutionSource, directoryOnly = false) {
    const { org, workspaceId, sessionId, parentGeneration } = source;
    this.#clientDeviceTenant(org);
    const home = identityStub(this.env);
    return cloudExecutionTransport(source, {
      directoryOnly,
      issuer: this.env.PO_IDENTITY_ISSUER!,
      hostId: this.env.PO_CLOUD_HOST_ID ?? 'po-cloud',
      starter: () => {
        this.#assertActive();
        if (
          (directoryOnly ? this.env.PO_MESH_CALLER_FILTERED_DISCOVERY : this.env.PO_MESH_SAME_OWNER_EXECUTION) !== 'on'
        )
          return undefined;
        const row = this.ctx.storage.sql
          .exec<{ starter: string }>(
            'SELECT t.starter FROM cloud_session_starters t JOIN cloud_coordinator_roles r ON r.session=t.session JOIN cloud_sessions s ON s.id=r.session AND s.workspace=r.workspace WHERE r.session=? AND r.workspace=?',
            sessionId,
            workspaceId,
          )
          .toArray()[0];
        return row && parsePoSessionStarter(JSON.parse(row.starter));
      },
      refresh: async (subject) => {
        const [role, allocated, incarnation] = await Promise.all([
          home.orgRole(subject, org),
          home.isWorkspaceAllocatedToOrg(subject, org, workspaceId),
          home.sessionIncarnation(subject, org),
        ]);
        if (role !== 'owner' || !allocated || incarnation !== parentGeneration) return undefined;
        await this.#syncRoster(subject, org, false);
        const roster = this.#network.roster(org);
        const manifests = await this.#capabilities.refresh(roster);
        const { consents } = await this.#workspaceObject(org, workspaceId).read(org, workspaceId);
        if (roster.epoch !== this.#network.roster(org).epoch) return undefined;
        return { manifests, consents };
      },
      roster: () => this.#network.roster(org),
      authority: (subject, deviceKeyId) =>
        home.federationAuthority({ issuer: this.env.PO_IDENTITY_ISSUER!, subject, org, deviceKeyId }),
      sign: (bytes) => this.#network.signBytes(bytes),
      mint: (request) => home.fetch(request),
      transport: this.federationTransport(org),
    });
  }

  /** Binding only. No tokens, grant envelopes or unqualified peer addresses leave this object. */
  async executionCandidates(source: CloudExecutionSource) {
    return this.#executionTransport(source).candidates();
  }

  async executionDispatch(
    source: CloudExecutionSource,
    host: CloudExecutionContext['host'],
    operation: CloudExecutionContext['operation'],
    input: unknown,
    grantId: string,
    readiness?: true,
  ) {
    if (readiness && this.env.PO_MESH_CALLER_FILTERED_DISCOVERY !== 'on') return { status: 403, body: null };
    return this.#executionTransport(source).dispatch(host, operation, input, grantId, readiness);
  }

  /** Binding-only revalidation, including after the coordinator waits for approval. */
  async executionAuthorized(context: CloudExecutionContext): Promise<boolean> {
    const { caller, host, workspaceId, coordinatorId, operation, grant } = context;
    const { org, principal, via } = caller;
    this.#clientDeviceTenant(org);
    if (
      !via ||
      host.networkId !== org ||
      host.hostId !== (this.env.PO_CLOUD_HOST_ID ?? 'po-cloud') ||
      ((operation === 'probe' || operation === 'admit') && this.env.PO_MESH_SAME_OWNER_EXECUTION !== 'on')
    )
      return false;
    const home = identityStub(this.env);
    const [authority, role, allocated, incarnation] = await Promise.all([
      home.federationAuthority({ ...principal, org, deviceKeyId: caller.device.keyId }),
      home.orgRole(principal.subject, org),
      home.isWorkspaceAllocatedToOrg(principal.subject, org, workspaceId),
      this.sessionMember(principal.issuer, principal.subject, org),
      this.#syncRoster(principal.subject, org, false),
    ]);
    this.#assertActive();
    const g = grant.payload;
    const now = Date.now();
    if (
      !authority ||
      authority.deviceRevoked ||
      role !== 'owner' ||
      !allocated ||
      incarnation === undefined ||
      (caller.orgIncarnation !== undefined && caller.orgIncarnation !== incarnation) ||
      (authority.orgIncarnation !== undefined && caller.orgIncarnation !== authority.orgIncarnation) ||
      (authority.orgRoleRevision !== undefined && caller.orgRoleRevision !== authority.orgRoleRevision) ||
      (authority.orgRevocationEpoch !== undefined && caller.orgRevocationEpoch !== authority.orgRevocationEpoch) ||
      !verifyEnvelope(authority.devicePublicKey, 'po/grant/v1', grant, now, workerWebSecurityCrypto) ||
      now < g.notBefore ||
      (g.revocationEpoch ?? 0) !== authority.revocationEpoch ||
      g.issuer !== principal.issuer ||
      g.subject !== principal.subject ||
      g.deviceKeyId !== caller.device.keyId ||
      g.networkId !== org ||
      g.workspaceId !== workspaceId ||
      g.grantId !== via.grantId ||
      g.callingHostId !== via.callingHostId ||
      g.targetHostId !== host.hostId ||
      !g.operations.includes('execution.' + operation)
    )
      return false;
    const roster = this.#network.roster(org);
    const endpoint = (id: string, generation = 1) =>
      roster.hosts.some(
        (h) =>
          h.hostId === id &&
          (h.enrollmentGeneration ?? 1) === generation &&
          h.owner.issuer === principal.issuer &&
          h.owner.subject === principal.subject,
      );
    if (
      !roster.hostTrust?.[via.callingHostId] ||
      !endpoint(via.callingHostId, g.callingEnrollmentGeneration) ||
      !endpoint(host.hostId, g.targetEnrollmentGeneration)
    )
      return false;
    const row = this.ctx.storage.sql
      .exec<{ starter: string }>(
        'SELECT t.starter FROM cloud_session_starters t JOIN cloud_coordinator_roles r ON r.session=t.session JOIN cloud_sessions s ON s.id=r.session AND s.workspace=r.workspace WHERE r.session=? AND r.workspace=?',
        coordinatorId,
        workspaceId,
      )
      .toArray()[0];
    if (!row) return false;
    const starter = JSON.parse(row.starter);
    return (
      starter.issuer === principal.issuer &&
      starter.subject === principal.subject &&
      starter.org === org &&
      starter.incarnation === incarnation
    );
  }

  async executionRecorded(context: CloudExecutionContext, id: string): Promise<boolean> {
    return (await this.executionAuthorized(context)) && cloudExecutionRecorded(this.ctx.storage, context, id);
  }

  async executionCapacity(context: CloudExecutionContext) {
    return (
      context.operation === 'probe' &&
      this.env.PO_MESH_CALLER_FILTERED_DISCOVERY === 'on' &&
      (await this.executionAuthorized(context)) &&
      cloudExecutionCapacity(this.ctx.storage, SESSION_CREATES_PER_HOUR, Date.now())
    );
  }

  async executionStart(context: CloudExecutionContext, id: string, name: string, brief: string): Promise<void> {
    if (context.operation !== 'admit' || !(await this.executionAuthorized(context)))
      throw new Error('Execution unavailable');
    this.#assertActive();
    cloudExecutionStart(this.ctx.storage, context, id, name, SESSION_CREATES_PER_HOUR);
    const {
      caller: { org },
      workspaceId,
    } = context;
    await this.#sessionObject(org, workspaceId, id).coordinatorPrompt(org, workspaceId, id, brief);
  }

  /** Binding-only directory read. Session roles are always booted from this authority, never from caller headers. */
  async coordinatorSession(org: string, workspaceId: string, sessionId: string) {
    this.#clientDeviceTenant(org);
    const session = this.#sessionRole(workspaceId, sessionId);
    if (!session) throw new Error('Unknown session');
    return session;
  }

  #sessionRole(workspaceId: string, sessionId: string) {
    const row = this.ctx.storage.sql
      .exec<{ name: string; coordinator: string | null; epoch: string | null }>(
        `SELECT s.name,r.session AS coordinator,h.epoch FROM cloud_sessions s
         LEFT JOIN cloud_coordinator_roles r ON r.session=s.id AND r.workspace=s.workspace
         LEFT JOIN cloud_assistant_roles h ON h.session=s.id WHERE s.id=? AND s.workspace=?`,
        sessionId,
        workspaceId,
      )
      .toArray()[0];
    if (!row) return undefined;
    // Provisioned and legacy coordinators implicitly start their first assistant tenure.
    return { name: row.name, coordinator: Boolean(row.coordinator), assistantEpoch: row.epoch ?? row.coordinator };
  }

  /**
   * Binding-only: who created a session, as recorded with its row, for a session booting without having seen a
   * forwarded request. Undefined for a session created before creators were kept, by a coordinator, or by Calendar
   * for an event with no owning session (a session-owned event copies its owner's).
   */
  async sessionStarter(org: string, workspaceId: string, sessionId: string): Promise<string | undefined> {
    this.#clientDeviceTenant(org);
    const row = this.ctx.storage.sql
      .exec<{ starter: string }>(
        'SELECT t.starter FROM cloud_session_starters t JOIN cloud_sessions s ON s.id=t.session WHERE s.id=? AND s.workspace=?',
        sessionId,
        workspaceId,
      )
      .toArray()[0];
    return row?.starter;
  }
  /** A recovered session fence stays closed until the directory has committed or aborted its transition. */
  async coordinatorTransitionActive(org: string, transition: string): Promise<boolean> {
    this.#clientDeviceTenant(org);
    return Boolean(
      this.ctx.storage.sql
        .exec<{ active: number }>('SELECT active FROM cloud_role_transitions WHERE id=?', transition)
        .toArray()[0]?.active,
    );
  }

  async #setCoordinatorRole(
    caller: PoFederationCaller,
    workspaceId: string,
    sessionId: string,
    coordinator: boolean,
    assistant: boolean,
  ): Promise<Response> {
    const { org } = caller;
    const current = this.#sessionRole(workspaceId, sessionId);
    if (!current) return Response.json({ error: 'Session not found.' }, { status: 404 });
    if (current.coordinator === coordinator && Boolean(current.assistantEpoch) === assistant)
      return new Response(null, { status: 204 });
    const previous = this.ctx.storage.sql
      .exec<{ session: string }>('SELECT session FROM cloud_coordinator_roles WHERE workspace=?', workspaceId)
      .toArray()[0]?.session;
    const affected = coordinator && previous ? [previous, sessionId] : [sessionId];
    const transition = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      'INSERT INTO cloud_role_transitions (id,active,updated_at) VALUES (?,1,?)',
      transition,
      Date.now(),
    );
    try {
      for (const id of affected) {
        const target = this.#sessionObject(org, workspaceId, id);
        if ((await target.sessionLevel(caller, workspaceId, id)) !== 'own')
          return new Response('not found', { status: 404 });
        if (!(await target.prepareCoordinatorRole(org, workspaceId, id, transition)))
          return Response.json(
            { error: 'Wait for the running turn to finish before changing roles.' },
            { status: 409 },
          );
      }
      this.#assertActive();
      this.ctx.storage.transactionSync(() => {
        if (previous && (coordinator || previous === sessionId))
          this.ctx.storage.sql.exec('DELETE FROM cloud_coordinator_roles WHERE session=?', previous);
        if (coordinator && previous)
          this.ctx.storage.sql.exec('DELETE FROM cloud_assistant_roles WHERE session=?', previous);
        if (assistant)
          this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO cloud_assistant_roles VALUES (?,?)',
            sessionId,
            current.assistantEpoch ?? transition,
          );
        else this.ctx.storage.sql.exec('DELETE FROM cloud_assistant_roles WHERE session=?', sessionId);
        if (coordinator)
          this.ctx.storage.sql.exec('INSERT INTO cloud_coordinator_roles VALUES (?,?)', sessionId, workspaceId);
        this.ctx.storage.sql.exec(
          'UPDATE cloud_role_transitions SET active=0, updated_at=? WHERE id=? AND active=1',
          Date.now(),
          transition,
        );
      });
      return new Response(null, { status: 204 });
    } finally {
      this.ctx.storage.sql.exec(
        'UPDATE cloud_role_transitions SET active=0, updated_at=? WHERE id=? AND active=1',
        Date.now(),
        transition,
      );
      // Fetch also recovers this persistent fence if delivery or the object fails here.
      await Promise.all(
        affected.map((id) =>
          this.#sessionObject(org, workspaceId, id).finishCoordinatorRole(org, workspaceId, id, transition),
        ),
      );
      await this.#scheduleRelayAlarm();
    }
  }

  /** Session communication follows the same symmetric coordinator edges as the Node hub. */
  #sessionPeers(org: string, workspaceId: string, callerId: string) {
    this.#assertSession(org, workspaceId, callerId);
    const rows = this.ctx.storage.sql
      .exec<{ id: string; workspace: string; name: string; coordinator: number }>(
        'SELECT s.id,s.workspace,s.name,CASE WHEN r.session IS NULL THEN 0 ELSE 1 END AS coordinator FROM cloud_sessions s LEFT JOIN cloud_coordinator_roles r ON r.session=s.id',
      )
      .toArray();
    const caller = rows.find((row) => row.id === callerId)!;
    const home = this.#homeWorkspace();
    const sessions = rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace,
      ...(row.coordinator ? { sessionProvenance: COORDINATOR_SESSION_PROVENANCE } : {}),
    }));
    const workspaces = this.ctx.storage.sql
      .exec<{ id: string }>('SELECT id FROM cloud_workspaces WHERE org=?', org)
      .toArray()
      .map(({ id }) => ({ id, ...(id === home ? { kind: 'session' as const } : {}) }));
    const source = sessions.find((session) => session.id === caller.id)!;
    const launched = new Set(
      this.ctx.storage.sql
        .exec<{ session: string; owner: string }>(
          'SELECT session, owner FROM cloud_session_launches WHERE session=? OR owner=?',
          callerId,
          callerId,
        )
        .toArray()
        .map((row) => (row.session === callerId ? row.owner : row.session)),
    );
    return rows.filter((peer) =>
      canSessionsCommunicate({
        source,
        target: sessions.find((session) => session.id === peer.id)!,
        sessions,
        dormantSessions: [], // The durable role table covers live and never-booted sessions alike.
        workspaces,
        filesOverlap: false,
        launched: launched.has(peer.id),
      }),
    );
  }

  /** Binding-only authorization, rechecked by the destination after boot as well. */
  async coordinatorPeer(org: string, workspaceId: string, callerId: string, targetId: string) {
    const target = this.#sessionPeers(org, workspaceId, callerId).find((peer) => peer.id === targetId);
    if (!target) throw new Error('Session is outside the communication scope.');
    if (this.ctx.storage.sql.exec('SELECT id FROM cloud_role_transitions WHERE active=1').toArray().length)
      throw new Error('Session roles are changing.');
    return target;
  }

  #directory(org: string) {
    if (this.env.PO_MESH_CALLER_FILTERED_DISCOVERY !== 'on') return;
    const hostId = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
    const roster = () => this.#network.roster(org);
    const self = roster().hosts.find((host) => host.hostId === hostId);
    if (!self) return;
    const owner = self.owner;
    return cloudDirectory({
      hostId,
      hostCrypto: workerHostCrypto,
      roster,
      visible: async () => {
        const view = await this.#memberRoster(owner.subject, org);
        return new Set(view?.payload.hosts.map((h) => h.payload.hostId));
      },
      coordinator: async (workspaceId) => {
        if (workspaceId === this.#homeWorkspace()) return;
        const current = () =>
          this.ctx.storage.sql
            .exec<{ sessionId: string; name: string; created: string }>(
              'SELECT s.id AS sessionId,s.name,s.created FROM cloud_sessions s JOIN cloud_coordinator_roles r ON r.session=s.id AND r.workspace=s.workspace JOIN cloud_workspaces w ON w.id=s.workspace WHERE w.org=? AND w.id=? AND NOT EXISTS (SELECT 1 FROM cloud_role_transitions WHERE active=1)',
              org,
              workspaceId,
            )
            .toArray()[0];
        const row = current();
        if (!row || !(await identityStub(this.env).isWorkspaceAllocatedToOrg(owner.subject, org, workspaceId))) return;
        const fence = await this.#sessionObject(org, workspaceId, row.sessionId).privateDirectoryFence(
          org,
          workspaceId,
          row.sessionId,
          owner,
        );
        const live = current();
        if (!fence || live?.sessionId !== row.sessionId || live.created !== row.created) return;
        return { ...live, generation: JSON.stringify([live.sessionId, live.created, fence]) };
      },
      read: (id, input, signal) => this.peerRequest(org, id, 'directory.discover', input, signal),
      relay: async (id, workspaceId, sessionId, input, signal) => {
        if (this.env.PO_MESH_SEALED_RELAY_RPC !== 'on') return;
        const parentGeneration = await this.sessionMember(owner.issuer, owner.subject, org);
        if (!parentGeneration || signal.aborted) return;
        const transport = this.#executionTransport({ org, workspaceId, sessionId, parentGeneration }, true);
        const candidates = (await transport.candidates()).filter((c) => c.host.hostId === id);
        if (candidates.length !== 1) return;
        const candidate = candidates[0]!;
        const result = await transport.dispatch(
          candidate.host,
          'discover',
          input,
          candidate.grantId,
          undefined,
          signal,
        );
        return result.status === 200 ? result.body : undefined;
      },
    });
  }

  async directoryPeers(org: string, workspaceId: string, callerId: string) {
    this.#clientDeviceTenant(org);
    if (this.env.PO_MESH_CALLER_FILTERED_DISCOVERY !== 'on') return [];
    const owner = this.#network.roster(org).members.find((member) => member.role === 'owner');
    if (!owner) return [];
    await this.#syncRoster(owner.principal.subject, org, false);
    return this.#directory(org)?.discover(workspaceId, callerId, AbortSignal.timeout(5000)) ?? [];
  }

  async coordinatorPeers(org: string, workspaceId: string, callerId: string) {
    const remote = await this.directoryPeers(org, workspaceId, callerId).catch(() => []);
    const local = this.#sessionPeers(org, workspaceId, callerId).map((peer) => ({
      sessionId: peer.id,
      name: peer.name,
      workspaceId: peer.workspace,
      ...(peer.coordinator ? { sessionProvenance: COORDINATOR_SESSION_PROVENANCE } : {}),
    }));
    return [...local, ...remote.map((peer) => ({ ...peer, workspaceId }))];
  }

  async coordinatorReadPeer(
    org: string,
    workspaceId: string,
    callerId: string,
    targetId: string,
  ): Promise<{ live: boolean; state?: PoHubSessionExecutionState }> {
    const target = await this.coordinatorPeer(org, workspaceId, callerId, targetId);
    // Copy the data and release the forwarded RPC result's disposal scope here.
    using result = await this.#sessionObject(org, target.workspace, targetId).coordinatorRead(
      org,
      target.workspace,
      targetId,
    );
    return { live: result.live, state: result.state };
  }

  async coordinatorSendPeer(org: string, workspaceId: string, callerId: string, targetId: string, message: string) {
    if (typeof message !== 'string' || !message.trim() || message.length > 8000) throw new Error('Invalid message.');
    const target = await this.coordinatorPeer(org, workspaceId, callerId, targetId);
    await this.#sessionObject(org, target.workspace, targetId).coordinatorSend(
      org,
      target.workspace,
      targetId,
      workspaceId,
      callerId,
      message,
    );
  }

  async coordinatorReserveRemoteStart(
    org: string,
    workspaceId: string,
    callerId: string,
    request: { name: string; brief: string; workspaceId?: string; attemptId: string },
  ): Promise<string> {
    if (typeof request.attemptId !== 'string' || !/^[A-Za-z0-9._:@-]{1,256}$/u.test(request.attemptId))
      throw new Error('Invalid attempt ID.');
    return this.#reserveCoordinatorStart(org, workspaceId, callerId, request, request.attemptId);
  }

  async #reserveCoordinatorStart(
    org: string,
    workspaceId: string,
    callerId: string,
    request: { name: string; brief: string; workspaceId?: string },
    attemptId?: string,
  ): Promise<string> {
    this.#clientDeviceTenant(org);
    if (!(await this.coordinatorSession(org, workspaceId, callerId)).coordinator)
      throw new Error('Only a coordinator can start sessions.');
    if (
      !request ||
      typeof request.name !== 'string' ||
      typeof request.brief !== 'string' ||
      (request.workspaceId !== undefined && (typeof request.workspaceId !== 'string' || !request.workspaceId.trim()))
    )
      throw new Error('Invalid session request.');
    const targetWorkspace = request.workspaceId?.trim() ?? workspaceId;
    const name = request.name.trim();
    const brief = request.brief.trim();
    if (!name || !brief) throw new Error('A started session needs a name and a brief.');
    assertCoordinatorBrief(brief);
    return this.#coordinatorMutation(async () => {
      if (!(await this.coordinatorSession(org, workspaceId, callerId)).coordinator)
        throw new Error('Coordinator role changed.');
      const home = this.#homeWorkspace();
      const admitted =
        this.ctx.storage.sql
          .exec('SELECT id FROM cloud_workspaces WHERE id=? AND org=?', targetWorkspace, org)
          .toArray().length > 0;
      assertCoordinatorStartScope(
        workspaceId,
        home,
        admitted
          ? { id: targetWorkspace, ...(targetWorkspace === home ? { kind: 'session' as const } : {}) }
          : undefined,
        this.ctx.storage.sql
          .exec('SELECT session FROM cloud_coordinator_roles WHERE workspace=?', targetWorkspace)
          .toArray().length > 0,
      );
      const at = Date.now();
      this.ctx.storage.sql.exec(
        'DELETE FROM cloud_coordinator_starts WHERE started<=?',
        at - COORDINATOR_START_WINDOW_MS,
      );
      const count = this.ctx.storage.sql
        .exec<{ count: number }>('SELECT COUNT(*) AS count FROM cloud_coordinator_starts WHERE session=?', callerId)
        .one().count;
      // Share the same serialized quota gate as local creation. Keep only opaque IDs, never briefs.
      const key = 'coordinator-remote:' + callerId;
      const recent = (this.ctx.storage.kv.get<{ attemptId: string; at: number }[]>(key) ?? []).filter(
        (entry) => at - entry.at < COORDINATOR_START_WINDOW_MS,
      );
      if (attemptId !== undefined && recent.some((entry) => entry.attemptId === attemptId)) return targetWorkspace;
      assertCoordinatorStartBudget(count + recent.length);
      if (attemptId !== undefined) {
        this.ctx.storage.kv.put(key, [...recent, { attemptId, at }]);
        return targetWorkspace;
      }
      const id = crypto.randomUUID();
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('INSERT INTO cloud_coordinator_starts VALUES (?,?)', callerId, at);
        this.ctx.storage.sql.exec(
          'INSERT INTO cloud_sessions (id,workspace,name,created) VALUES (?,?,?,?)',
          id,
          targetWorkspace,
          name,
          new Date(at).toISOString(),
        );
        // Independent starts retain the verified initiating identity, not the coordinator's sharing grants.
        this.ctx.storage.sql.exec(
          'INSERT INTO cloud_session_starters (session,starter) SELECT ?,t.starter FROM cloud_session_starters t JOIN cloud_sessions s ON s.id=t.session WHERE s.id=? AND s.workspace=?',
          id,
          callerId,
          workspaceId,
        );
      });
      return id;
    });
  }

  /** Binding-only coordinator capability, with Home fallback only for unassigned workspaces. */
  async coordinatorStartSession(
    org: string,
    workspaceId: string,
    callerId: string,
    request: { name: string; brief: string; workspaceId?: string },
  ): Promise<{ sessionId: string; promptError?: string }> {
    const sessionId = await this.#reserveCoordinatorStart(org, workspaceId, callerId, request);
    const targetWorkspace = request.workspaceId?.trim() ?? workspaceId;
    const brief = request.brief.trim();
    try {
      await this.#sessionObject(org, targetWorkspace, sessionId).coordinatorPrompt(
        org,
        targetWorkspace,
        sessionId,
        // ponytail: plain brief, since po-goal has no po/fs on Cloud; send `/goal -- ${brief}` once Cloud runs goals.
        brief,
      );
    } catch (error) {
      // The durable transaction committed. Keep its quota and return its id, never silently retry creation.
      return { sessionId, promptError: error instanceof Error ? error.message : String(error) };
    }
    return { sessionId };
  }

  #sessionSummary(session: Record<string, SqlStorageValue>, workspaceId: string) {
    return {
      id: session.id,
      name: session.name,
      workspaceId,
      ...(session.coordinator || session.assistant ? { bot: {} } : {}),
      ...(session.coordinator ? { sessionProvenance: COORDINATOR_SESSION_PROVENANCE } : {}),
      cwd: '/workspace',
      createdAt: session.created,
      updatedAt: session.created,
      phase: 'idle',
      phaseSince: session.created,
      // A Durable Object session is always reachable on demand, the cloud equivalent of a hub-attached process.
      // Clients enable the composer only for attached sessions.
      attach: 'attached',
      pendingMessageCount: 0,
      everPrompted: false,
      ...sessionAttentionFields(session),
    };
  }

  #workspaceObject(org: string, workspaceId: string) {
    return this.env.PO_WORKSPACES.get(this.env.PO_WORKSPACES.idFromName(`${org}/${workspaceId}`));
  }

  async #compositions(request: Request, org: string, subject: string): Promise<Response> {
    await this.#syncRoster(subject, org);
    const roster = this.#network.roster(org);
    const localHostId = this.env.PO_CLOUD_HOST_ID ?? 'po-cloud';
    const owner = roster.hosts.find((host) => host.hostId === localHostId)?.owner;
    if (!owner) return new Response('owner unavailable', { status: 403 });
    const manifests = await this.#capabilities.refresh(roster);
    const allocations = await identityStub(this.env).listOrgWorkspaces(subject, org);
    const selected = new URL(request.url).searchParams.get('workspaceId');
    if (selected && !allocations.some((allocation) => allocation.workspaceId === selected))
      return new Response('forbidden', { status: 403 });
    const workspaces = await Promise.all(
      allocations.map(async ({ workspaceId }) => {
        const { consents } = await this.#workspaceObject(org, workspaceId).read(org, workspaceId);
        return {
          id: workspaceId,
          root: `/workspace/${workspaceId}`,
          providers: effectiveProviders({
            workspaceId,
            owner,
            localHostId,
            local: manifests.get(localHostId),
            roster,
            manifests,
            consents,
            now: Date.now(),
          }),
        };
      }),
    );
    const config = selected ? (await this.#workspaceObject(org, selected).read(org, selected)).config : {};
    const mount = selected ? { scope: 'workspace', workspaceId: selected } : { scope: 'host' };
    return Response.json({
      network: { hostId: localHostId, networkId: org },
      workspaces,
      template: {
        ...(config.web?.template ? { id: config.web.template } : {}),
        ...(config.web?.backdrop ? { backdrop: config.web.backdrop } : {}),
        mount,
      },
      nativeTemplate: { ...(config.native?.template ? { id: config.native.template } : {}), mount },
    });
  }

  #workspace(id: string) {
    const row = this.ctx.storage.sql
      .exec<{ name: string }>('SELECT name FROM cloud_workspaces WHERE id=?', id)
      .toArray()[0];
    return {
      id,
      name: row?.name ?? id,
      root: `/workspace/${id}`,
      sessions: [],
      ...(id === this.#homeWorkspace() ? { kind: 'session' as const } : {}),
    };
  }

  /** Owner/admin REST over the org's URL MCP servers. Header values are write-only. */
  async #mcpServers(
    request: Request,
    route: CloudRoute,
    org: string,
    readJson: () => Promise<unknown>,
  ): Promise<Response> {
    const list = () =>
      this.ctx.storage.sql
        .exec<{ name: string; url: string; header_names: string }>(
          'SELECT name,url,header_names FROM cloud_mcp_servers ORDER BY name',
        )
        .toArray()
        .map((row) => ({ name: row.name, url: row.url, headerNames: JSON.parse(row.header_names) as string[] }));
    const segment = /\/mcp-servers\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
    if (route.operation === 'GET:mcp-servers') {
      if (segment) return new Response('not found', { status: 404 });
      return Response.json({ servers: list() });
    }
    if (route.operation === 'DELETE:mcp-servers') {
      const name = segment ? decodeURIComponent(segment) : '';
      if (!this.ctx.storage.sql.exec('SELECT name FROM cloud_mcp_servers WHERE name=?', name).toArray().length)
        return new Response('not found', { status: 404 });
      this.ctx.storage.sql.exec('DELETE FROM cloud_mcp_servers WHERE name=?', name);
      return new Response(null, { status: 204 });
    }
    if (route.operation !== 'POST:mcp-servers' || segment) return new Response('not found', { status: 404 });
    const input: unknown = await readJson();
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return new Response('expected { name, url, headers }', { status: 400 });
    const { name, url, headers = {} } = input as { name?: unknown; url?: unknown; headers?: unknown };
    if (typeof name !== 'string' || !MCP_SERVER_NAME.test(name))
      return new Response('name must be 1-64 letters, digits, - or _', { status: 400 });
    if (typeof url !== 'string' || url.length > 2048) return new Response('url must be a string', { status: 400 });
    const refusal = outboundHostRefusal(url, { protocols: ['https:'], blockedHosts: mcpBlockedHosts(this.env) });
    if (refusal) return new Response(refusal, { status: 400 });
    if (!headers || typeof headers !== 'object' || Array.isArray(headers))
      return new Response('headers must be an object of strings', { status: 400 });
    const entries = Object.entries(headers as Record<string, unknown>);
    if (
      entries.length > 32 ||
      entries.some(
        ([key, value]) =>
          !HEADER_NAME.test(key) ||
          RESERVED_HEADERS.has(key.toLowerCase()) ||
          typeof value !== 'string' ||
          value.length > 8192 ||
          /[\r\n\0]/u.test(value),
      )
    )
      return new Response('headers must be at most 32 valid header names with string values', { status: 400 });
    const others = this.ctx.storage.sql
      .exec<{ count: number }>('SELECT COUNT(*) AS count FROM cloud_mcp_servers WHERE name<>?', name)
      .one().count;
    if (others >= MAX_MCP_SERVERS) return new Response('MCP server limit reached', { status: 429 });
    const { wrapped, sealed } = await sealSecret(
      this.env.PO_ORG_KEY_WRAP,
      JSON.stringify(headers),
      `${org}/mcp/${name}`,
    );
    this.#assertActive();
    const headerNames = entries.map(([key]) => key);
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO cloud_mcp_servers (name,url,header_names,wrapped,sealed) VALUES (?,?,?,?,?)',
      name,
      new URL(url).href,
      JSON.stringify(headerNames),
      wrapped,
      sealed,
    );
    return Response.json({ server: { name, url: new URL(url).href, headerNames } }, { status: 201 });
  }
}
