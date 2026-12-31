import { Result, Schema } from 'effect';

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

const id = Schema.String.check(Schema.isBetweenCodePoints(1, 256), Schema.isPattern(/^[!-~\u0080-\uFFFF]+$/));
const token = Schema.String.check(Schema.isBetweenCodePoints(32, 256), Schema.isPattern(/^[A-Za-z0-9_-]+$/));
const generation = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
const port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const pid = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }));
const tool = Schema.Literals(['po-logsink', 'po-mcp-proxy', 'browse-tool']);
const resource = { tool, resourceKey: id };
const mutation = { ...resource, idempotencyKey: id };
const lease = { leaseId: id, generation };
const portClaim = { ...mutation, ...lease, claimToken: token };
const lock = { ...mutation, fencingToken: generation, lockToken: token };
const browser = {
  profileName: Schema.optional(Schema.String.check(Schema.isBetweenCodePoints(1, 256))),
  userDataDir: Schema.String.check(Schema.isBetweenCodePoints(1, 4096)),
  mode: Schema.Literals(['extension', 'vm', 'playwright']),
};
const released = Schema.Struct({ released: Schema.Boolean });
const session = Schema.Struct({
  sessionId: id,
  workspaceId: id,
  generation,
  name: Schema.String.check(Schema.isMaxCodePoints(1024)),
});

export const RegistryErrorSchema = Schema.Struct({
  code: Schema.Literals([
    'PO_SERVER_UNAVAILABLE',
    'PO_REGISTRY_CONFLICT',
    'PO_REGISTRY_STALE_LEASE',
    'PO_REGISTRY_UNAUTHORIZED',
    'PO_OS_CAPABILITY_UNAVAILABLE',
  ]),
  message: Schema.String.check(Schema.isBetweenCodePoints(1, 1024)),
});
export type RegistryError = typeof RegistryErrorSchema.Type;
export type RegistryErrorCode = RegistryError['code'];

export const REGISTRY_API_PREFIX = '/api/registry/v1/';
function operation<R extends Schema.Top, S extends Schema.Top>(name: string, request: R, response: S) {
  return { method: 'POST', path: REGISTRY_API_PREFIX + name, request, response } as const;
}

/** Clients generate fresh random secrets for new claims. Never echo them, even on success.
 * The server maps the tool and resource selector to an admitted key within its own authority. */
export const registryOperations = {
  'browser/lookup': operation(
    'browser/lookup',
    Schema.Struct({ tool: Schema.Literal('browse-tool'), resourceKey: id }),
    Schema.Struct({ browser: Schema.Union([Schema.Null, Schema.Struct({ ...browser, pid, leaseId: id })]) }),
  ),
  'lease/lookup': operation(
    'lease/lookup',
    Schema.Struct(resource),
    Schema.Struct({ lease: Schema.Union([Schema.Null, Schema.Struct({ port, pid, processLeaseId: id })]) }),
  ),
  'port/claim': operation(
    'port/claim',
    Schema.Struct({ ...mutation, port, claimToken: token }),
    Schema.Struct({ ...lease, port, expiresAt: generation }),
  ),
  'port/confirm': operation(
    'port/confirm',
    Schema.Struct({ ...portClaim, pid }),
    Schema.Struct({ confirmed: Schema.Literal(true) }),
  ),
  'port/release': operation('port/release', Schema.Struct(portClaim), released),
  'process/register': operation(
    'process/register',
    Schema.Struct({
      ...mutation,
      pid,
      leaseToken: token,
      browser: Schema.optional(Schema.Struct(browser)),
      portClaim: Schema.optional(Schema.Struct({ ...lease, claimToken: token })),
    }),
    Schema.Struct(lease),
  ),
  // For po-mcp-proxy, leaseId 'bridgeCount' on bridge:<64 lowercase hex digits>
  // asks whether any bridge for this runtime is alive, without listing processes.
  'process/status': operation(
    'process/status',
    Schema.Struct({ ...resource, leaseId: id }),
    Schema.Struct({ alive: Schema.Boolean }),
  ),
  'process/release': operation(
    'process/release',
    Schema.Struct({ ...mutation, ...lease, leaseToken: token }),
    released,
  ),
  'lock/acquire': operation(
    'lock/acquire',
    Schema.Struct({ ...mutation, lockToken: token }),
    Schema.Struct({ fencingToken: generation, expiresAt: generation }),
  ),
  'lock/confirm': operation(
    'lock/confirm',
    Schema.Struct({ ...lock, processLeaseId: id, leaseToken: token }),
    Schema.Struct({ confirmed: Schema.Literal(true) }),
  ),
  'lock/release': operation('lock/release', Schema.Struct(lock), released),
  'session/list': operation(
    'session/list',
    Schema.Struct({ cursor: Schema.optional(id) }),
    Schema.Struct({
      sessions: Schema.mutable(Schema.Array(session)).check(Schema.isMaxLength(100)),
      cursor: Schema.optional(id),
    }),
  ),
  'session/get': operation(
    'session/get',
    Schema.Struct({ sessionId: id }),
    Schema.Struct({ session: Schema.Union([Schema.Null, session]) }),
  ),
  'session/close': operation(
    'session/close',
    Schema.Struct({ sessionId: id, generation, idempotencyKey: id }),
    Schema.Struct({ closed: Schema.Boolean }),
  ),
};

type Operations = typeof registryOperations;
export type RegistryOperation = keyof Operations;
export type RegistryRequest<O extends RegistryOperation> = Operations[O]['request']['Type'];
export type RegistryResponse<O extends RegistryOperation> = Operations[O]['response']['Type'];

export function isRegistryRequest<O extends RegistryOperation>(op: O, value: unknown): value is RegistryRequest<O> {
  return Result.isSuccess(
    Schema.decodeUnknownResult(registryOperations[op].request, { onExcessProperty: 'error' })(value),
  );
}
export function isRegistryResponse<O extends RegistryOperation>(op: O, value: unknown): value is RegistryResponse<O> {
  return Result.isSuccess(
    Schema.decodeUnknownResult(registryOperations[op].response, { onExcessProperty: 'error' })(value),
  );
}
export function isRegistryError(value: unknown): value is RegistryError {
  return Result.isSuccess(Schema.decodeUnknownResult(RegistryErrorSchema, { onExcessProperty: 'error' })(value));
}
