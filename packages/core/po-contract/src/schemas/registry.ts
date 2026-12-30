import { type Static, type TProperties, type TSchema, Type } from 'typebox';
import { Check } from 'typebox/value';

export interface RegistryProcessIdentity {
  pid: number;
  processStartId: string;
}

/** Reject unsupported or unverifiable probes with code PO_OS_CAPABILITY_UNAVAILABLE. */
export interface RegistryOsCapabilities {
  /** Null only when the process is definitely absent. */
  processStartId(pid: number): Promise<string | null>;
  isAlive(identity: RegistryProcessIdentity): Promise<boolean>;
  processGroup(pid: number): Promise<{ pgid: number; isGroupLeader: boolean } | null>;
  /** Recheck identity immediately before signalling; groups require verified leadership. */
  signal(
    identity: RegistryProcessIdentity,
    signal: 'SIGTERM' | 'SIGKILL' | 'SIGINT',
    group?: boolean,
  ): Promise<boolean>;
  /** True if a loopback bind/listen succeeded. Not a reservation. */
  probePort(port: number): Promise<boolean>;
  health(url: string, timeoutMs: number): Promise<boolean>;
}

export interface RegistryOpenSession {
  homeScope: string;
  sessionId: string;
  generation: number;
  revision: number;
  workspaceId: string;
  parentSessionId?: string;
  coordinatorSessionId?: string;
  cwd: string;
  groupingRoot?: string;
  repoRoot?: string;
  groups: readonly string[];
  assistantId?: string;
  assistantRevision?: number;
  appliedProfile?: unknown;
  recovery: unknown;
  summary?: string;
  createdAt: number;
  updatedAt: number;
}

interface RegistryLease {
  authorityScope: string;
  leaseId: string;
  ownerKind: string;
  ownerId: string;
  generation: number;
  metadata?: Record<string, unknown>;
}

export interface RegistryPortLease extends RegistryLease {
  port: number;
  serviceKey: string;
  claimTokenHash: string;
  state: 'claimed' | 'confirmed';
  expiresAt: number | null;
  processLeaseId: string | null;
}

export interface RegistryProcessLease extends RegistryLease, RegistryProcessIdentity {
  resourceKey: string | null;
  leaseTokenHash: string;
  pgid: number | null;
  isGroupLeader: boolean;
  state: 'active' | 'stopping';
  commandSummary: string;
}

export interface RegistryRuntimeLock {
  authorityScope: string;
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  lockTokenHash: string;
  state: 'starting' | 'confirmed';
  expiresAt: number | null;
  processLeaseId: string | null;
}

export interface RegistryTransfer {
  transferId: string;
  sessionId: string;
  sourceHome: string;
  destHome: string;
  sourceGeneration: number;
  state: 'staged' | 'dest_committed' | 'completed' | 'aborted';
  manifest: unknown;
  createdAt: number;
  updatedAt: number;
}

const strict = <P extends TProperties>(properties: P) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\x00-\x20\x7f]+$' });
const token = Type.String({ minLength: 32, maxLength: 256, pattern: '^[A-Za-z0-9_-]+$' });
const generation = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const port = Type.Integer({ minimum: 1, maximum: 65535 });
const pid = Type.Integer({ minimum: 1, maximum: 2147483647 });
const tool = Type.Union([Type.Literal('po-logsink'), Type.Literal('po-mcp-proxy'), Type.Literal('browse-tool')]);
const resource = { tool, resourceKey: id };
const mutation = { ...resource, idempotencyKey: id };
const lease = { leaseId: id, generation };
const portClaim = { ...mutation, ...lease, claimToken: token };
const lock = { ...mutation, fencingToken: generation, lockToken: token };
const browser = {
  profileName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  userDataDir: Type.String({ minLength: 1, maxLength: 4096 }),
  mode: Type.Union([Type.Literal('extension'), Type.Literal('vm'), Type.Literal('playwright')]),
};
const released = strict({ released: Type.Boolean() });
const session = strict({ sessionId: id, workspaceId: id, generation, name: Type.String({ maxLength: 1024 }) });

export const RegistryErrorSchema = strict({
  code: Type.Union([
    Type.Literal('PO_SERVER_UNAVAILABLE'),
    Type.Literal('PO_REGISTRY_CONFLICT'),
    Type.Literal('PO_REGISTRY_STALE_LEASE'),
    Type.Literal('PO_REGISTRY_UNAUTHORIZED'),
    Type.Literal('PO_OS_CAPABILITY_UNAVAILABLE'),
  ]),
  message: Type.String({ minLength: 1, maxLength: 1024 }),
});
export type RegistryError = Static<typeof RegistryErrorSchema>;
export type RegistryErrorCode = RegistryError['code'];

export const REGISTRY_API_PREFIX = '/api/registry/v1/';
function operation<R extends TSchema, S extends TSchema>(name: string, request: R, response: S) {
  return { method: 'POST', path: REGISTRY_API_PREFIX + name, request, response } as const;
}

/** Clients generate fresh random secrets for new claims. Never echo them, even on success.
 * The server maps the tool and resource selector to an admitted key within its own authority. */
export const registryOperations = {
  'browser/lookup': operation(
    'browser/lookup',
    strict({ tool: Type.Literal('browse-tool'), resourceKey: id }),
    strict({ browser: Type.Union([Type.Null(), strict({ ...browser, pid, leaseId: id })]) }),
  ),
  'lease/lookup': operation(
    'lease/lookup',
    strict(resource),
    strict({ lease: Type.Union([Type.Null(), strict({ port, pid, processLeaseId: id })]) }),
  ),
  'port/claim': operation(
    'port/claim',
    strict({ ...mutation, port, claimToken: token }),
    strict({ ...lease, port, expiresAt: generation }),
  ),
  'port/confirm': operation('port/confirm', strict({ ...portClaim, pid }), strict({ confirmed: Type.Literal(true) })),
  'port/release': operation('port/release', strict(portClaim), released),
  'process/register': operation(
    'process/register',
    strict({
      ...mutation,
      pid,
      leaseToken: token,
      browser: Type.Optional(strict(browser)),
      portClaim: Type.Optional(strict({ ...lease, claimToken: token })),
    }),
    strict(lease),
  ),
  // For po-mcp-proxy, leaseId 'bridgeCount' on bridge:<64 lowercase hex digits>
  // asks whether any bridge for this runtime is alive, without listing processes.
  'process/status': operation(
    'process/status',
    strict({ ...resource, leaseId: id }),
    strict({ alive: Type.Boolean() }),
  ),
  'process/release': operation('process/release', strict({ ...mutation, ...lease, leaseToken: token }), released),
  'lock/acquire': operation(
    'lock/acquire',
    strict({ ...mutation, lockToken: token }),
    strict({ fencingToken: generation, expiresAt: generation }),
  ),
  'lock/confirm': operation(
    'lock/confirm',
    strict({ ...lock, processLeaseId: id, leaseToken: token }),
    strict({ confirmed: Type.Literal(true) }),
  ),
  'lock/release': operation('lock/release', strict(lock), released),
  'session/list': operation(
    'session/list',
    strict({ cursor: Type.Optional(id) }),
    strict({ sessions: Type.Array(session, { maxItems: 100 }), cursor: Type.Optional(id) }),
  ),
  'session/get': operation(
    'session/get',
    strict({ sessionId: id }),
    strict({ session: Type.Union([Type.Null(), session]) }),
  ),
  'session/close': operation(
    'session/close',
    strict({ sessionId: id, generation, idempotencyKey: id }),
    strict({ closed: Type.Boolean() }),
  ),
};

type Operations = typeof registryOperations;
export type RegistryOperation = keyof Operations;
export type RegistryRequest<O extends RegistryOperation> = Static<Operations[O]['request']>;
export type RegistryResponse<O extends RegistryOperation> = Static<Operations[O]['response']>;

export function isRegistryRequest<O extends RegistryOperation>(op: O, value: unknown): value is RegistryRequest<O> {
  return Check(registryOperations[op].request, value);
}
export function isRegistryResponse<O extends RegistryOperation>(op: O, value: unknown): value is RegistryResponse<O> {
  return Check(registryOperations[op].response, value);
}
export function isRegistryError(value: unknown): value is RegistryError {
  return Check(RegistryErrorSchema, value);
}
