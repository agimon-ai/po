import { defineServiceContract } from './serverScope';

export const PO_SPACE_SERVICE = 'po/space';
/** Always offered while po-space is bound. Providers may not take it. */
export const PO_PERSONAL_SPACE = 'personal';

/** Who is asking. Callers fill it from a verified request or session identity, never from input. */
export interface PoSpaceCaller {
  /** Absent for the host's own owner: a local caller, or a session nobody signed in to start. */
  readonly principal?: { readonly issuer: string; readonly subject: string };
  /** The org the caller acts in, when verified. Providers that share by org check membership in it. */
  readonly org?: string;
}

/** The caller for a verified person (a session's recorded starter, or a request's caller), or the owner when none. */
export function poSpaceCallerOf(
  person: { readonly issuer: string; readonly subject: string; readonly org?: string } | undefined,
): PoSpaceCaller {
  if (!person) return {};
  return { principal: { issuer: person.issuer, subject: person.subject }, ...(person.org ? { org: person.org } : {}) };
}

export type PoSpaceKind = 'personal' | 'provider' | 'custom';

export interface PoSpaceCapabilities {
  readonly renameSpace: boolean;
  readonly deleteSpace: boolean;
  readonly writeFiles: boolean;
  readonly deleteFiles: boolean;
  readonly moveIn: boolean;
  readonly moveOut: boolean;
}

export const PO_PERSONAL_SPACE_CAPABILITIES: PoSpaceCapabilities = {
  renameSpace: false,
  deleteSpace: false,
  writeFiles: true,
  deleteFiles: true,
  moveIn: true,
  moveOut: true,
};

export const PO_CUSTOM_SPACE_CAPABILITIES: PoSpaceCapabilities = {
  renameSpace: true,
  deleteSpace: true,
  writeFiles: true,
  deleteFiles: true,
  moveIn: true,
  moveOut: true,
};

export const PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES: PoSpaceCapabilities = {
  renameSpace: false,
  deleteSpace: false,
  writeFiles: false,
  deleteFiles: false,
  moveIn: true,
  moveOut: false,
};

export interface PoSpaceInfo {
  readonly id: string;
  readonly label: string;
  readonly kind: PoSpaceKind;
  readonly capabilities: PoSpaceCapabilities;
}

/** Where one space lives for one caller, on the host's own files. */
export interface PoSpaceLocation {
  /** Absolute folder in the host's `po/fs` (Node: its disk). */
  readonly root: string;
  /**
   * Set only when other computers reach the same storage, such as a cloud space: clients show files with the same
   * key once. Absent: the files belong to this computer alone.
   */
  readonly key?: string;
  readonly kind?: PoSpaceKind;
  readonly label?: string;
  readonly capabilities?: PoSpaceCapabilities;
  /** Physical backing store + canonical prefix key used to serialize concurrent writers across routes. */
  readonly coordinatorKey?: string;
  /** Stable incarnation identifier for this space instance. Changing it prevents private child partitions from inheriting prior data. */
  readonly incarnation?: string;
  /** Stable host or provider identity used to scope private child partitions across providers. */
  readonly providerIdentity?: string;
  /** Must be true for this space to host nested personal-in-space partitions. Defaults to false (fail closed). */
  readonly supportsPersonalPartition?: boolean;
}

/** Added by an auth plugin. It alone decides who may use its space. */
export interface PoSpaceProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities?: Partial<PoSpaceCapabilities>;
  /** Checked on every call. undefined: this caller has no such space. */
  resolve(caller: PoSpaceCaller, signal: AbortSignal): Promise<PoSpaceLocation | undefined>;
}

/** One file leaving a session folder, named relative to that folder. */
export interface PoSpaceMoveSource {
  readonly root: string;
  readonly path: string;
  /** The source folder's privacy rule for files under `workflow/`; absent refuses them. */
  readonly visible?: (relative: string, kind: 'file' | 'directory') => boolean;
}

export interface PoSpaceMoved {
  readonly path: string;
  /** `@space:<id>/<path>`, how a message names the moved file. */
  readonly reference: string;
  /** Set when the space copy exists but the source could not be removed. */
  readonly partial?: string;
}

export interface PoSpaceFileStat {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly modifiedAt: number;
  readonly sha256?: string;
  readonly etag?: string;
}

export interface PoSpaceFolderStat {
  readonly path: string;
  readonly name: string;
  readonly modifiedAt: number;
}

export interface PoSpaceListingResult {
  readonly items: PoSpaceFileStat[];
  readonly folders: PoSpaceFolderStat[];
  readonly inventoryDigest: string;
}

export interface PoSpaceWriteOptions {
  /** When set, the write succeeds only if the existing file matches this SHA-256 hex digest (409 otherwise). */
  readonly expectedSha256?: string;
  /** When true, the write fails with 409 if a file or folder already exists at the target path. */
  readonly createOnly?: boolean;
}

export interface PoSpaceWriteResult {
  readonly path: string;
  readonly size: number;
  readonly modifiedAt: number;
  readonly sha256: string;
  readonly etag: string;
}

export interface PoSpaceTrashEntry {
  readonly entryId: string;
  readonly kind: 'file' | 'folder' | 'space';
  readonly spaceId: string;
  readonly spaceLabel: string;
  readonly originalPath?: string;
  readonly name: string;
  readonly deletedAt: number;
  readonly itemCount: number;
  readonly size: number;
}

export interface PoSpaceDeleteResult {
  readonly trashEntry: PoSpaceTrashEntry;
}

export interface PoSpaceRestoreOptions {
  /** When true and the original path/name is occupied, restore under a non-colliding "(restored)" suffix. */
  readonly renameOnConflict?: boolean;
}

export interface PoSpaceRestoreResult {
  readonly restoredKind: 'file' | 'folder' | 'space';
  readonly spaceId: string;
  readonly path?: string;
  readonly label?: string;
}

export interface PoSpaceSessionAudience {
  readonly visibility: 'private' | 'team';
  /** True when anyone other than the session starter/owner can view or interact with the session. */
  readonly sharedWithOthers: boolean;
  readonly org?: string;
}

export interface PoSpaceSessionTarget {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly starter?: PoSpaceCaller;
  readonly audience: PoSpaceSessionAudience;
}

export interface PoSpaceSessionEligibility {
  readonly eligible: boolean;
  readonly ineligibleReason?: string;
}

/** Target for a private personal partition nested inside an admitted parent Space. */
export interface PoSpacePartitionTarget {
  readonly kind: 'personal-in-space';
  readonly parentSpaceId: string;
}

/** Canonical identity tuple that scopes one private personal-in-space partition. */
export interface PoSpacePartitionKey {
  readonly providerIdentity: string;
  readonly parentSpaceId: string;
  readonly parentIncarnation: string;
  readonly issuer: string;
  readonly subject: string;
  readonly org?: string;
  readonly localTenancy?: string;
}

/** Physical location of a resolved personal-in-space partition, isolated from its parent Space root. */
export interface PoSpacePartitionLocation {
  readonly root: string;
  readonly parentSpaceId: string;
  readonly parentIncarnation: string;
  readonly providerIdentity: string;
  readonly partitionId: string;
  readonly key?: string;
  readonly coordinatorKey?: string;
  readonly capabilities: PoSpaceCapabilities;
}

/** Host policy controlling whether nested personal-in-space partitions are enabled. */
export interface PoSpacePersonalPartitionPolicy {
  readonly enabled: boolean;
  readonly hostIdentity?: string;
  readonly localTenancy?: string;
}

export interface PoSpacePickerSession {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly state: 'running' | 'waiting' | 'idle';
  readonly workspaceId?: string;
  readonly eligible: boolean;
  readonly ineligibleReason?: string;
}

export interface PoSpaceMutationCoordinator {
  run<T>(coordinatorKey: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export const PO_SPACE_COORDINATOR_SERVICE = 'po/spaceCoordinator';

export const PO_SPACE_COORDINATOR_CONTRACT = defineServiceContract<PoSpaceMutationCoordinator>()(
  PO_SPACE_COORDINATOR_SERVICE,
  {
    scope: 'host',
    description: 'Serialize concurrent Space mutations by physical backing store and canonical prefix.',
  },
);

export interface PoSpaceService {
  /** Personal first, then custom spaces, then each provider that resolves for this caller. */
  spaces(caller: PoSpaceCaller, signal: AbortSignal): Promise<PoSpaceInfo[]>;
  /** undefined for an unknown id or a space this caller may not use. */
  resolve(caller: PoSpaceCaller, id: string, signal: AbortSignal): Promise<PoSpaceLocation | undefined>;
  /**
   * Moves one file into a space without ever overwriting: a clash fails with status 409 and nothing changes.
   * An unknown or refused space fails with status 404.
   */
  moveIn(caller: PoSpaceCaller, id: string, source: PoSpaceMoveSource, signal: AbortSignal): Promise<PoSpaceMoved>;
  /** Creates a new custom space with a stable ID and editable label. */
  createSpace(caller: PoSpaceCaller, label: string, signal: AbortSignal): Promise<PoSpaceInfo>;
  /** Renames a custom space label without changing its stable ID or breaking @space: references. */
  renameSpace(caller: PoSpaceCaller, id: string, label: string, signal: AbortSignal): Promise<PoSpaceInfo>;
  /** Soft-deletes a custom space into the caller's private Recently deleted area. */
  deleteSpace(
    caller: PoSpaceCaller,
    id: string,
    expectedInventoryDigest: string | undefined,
    signal: AbortSignal,
  ): Promise<PoSpaceDeleteResult>;
  /** Lists files, explicit folders, and an inventory digest for one space. */
  list(caller: PoSpaceCaller, id: string, signal: AbortSignal): Promise<PoSpaceListingResult>;
  /** Creates an explicit folder inside a writable space (409 on clash). */
  createFolder(caller: PoSpaceCaller, id: string, folderPath: string, signal: AbortSignal): Promise<PoSpaceFolderStat>;
  /** Publishes a file in a writable space without replacing an existing entry (409 on clash). */
  createFile(
    caller: PoSpaceCaller,
    id: string,
    filePath: string,
    content: string | Uint8Array,
    signal: AbortSignal,
  ): Promise<PoSpaceWriteResult>;
  /** Creates or updates a file in a writable space with optional createOnly or expectedSha256 conditional check. */
  writeFile(
    caller: PoSpaceCaller,
    id: string,
    filePath: string,
    content: Uint8Array,
    options: PoSpaceWriteOptions | undefined,
    signal: AbortSignal,
  ): Promise<PoSpaceWriteResult>;
  /** Renames a file or folder within the same space without clobbering (409 on clash). */
  renameEntry(
    caller: PoSpaceCaller,
    id: string,
    fromPath: string,
    toPath: string,
    signal: AbortSignal,
  ): Promise<{ readonly path: string; readonly kind: 'file' | 'folder' }>;
  /** Moves a file or folder between spaces using copy+verify+delete, preserving a partial receipt if cleanup fails. */
  moveEntry(
    caller: PoSpaceCaller,
    fromSpaceId: string,
    fromPath: string,
    toSpaceId: string,
    toPath: string | undefined,
    signal: AbortSignal,
  ): Promise<PoSpaceMoved>;
  /** Soft-deletes a file or folder into the caller's private Recently deleted area. */
  deleteEntry(
    caller: PoSpaceCaller,
    id: string,
    entryPath: string,
    expectedInventoryDigest: string | undefined,
    signal: AbortSignal,
  ): Promise<PoSpaceDeleteResult>;
  /** Lists the caller's private Recently deleted entries. */
  listTrash(caller: PoSpaceCaller, signal: AbortSignal): Promise<PoSpaceTrashEntry[]>;
  /** Restores a Recently deleted entry without overwriting live content (409 on collision unless renameOnConflict). */
  restoreTrash(
    caller: PoSpaceCaller,
    entryId: string,
    options: PoSpaceRestoreOptions | undefined,
    signal: AbortSignal,
  ): Promise<PoSpaceRestoreResult>;
  /** Permanently purges a Recently deleted entry. */
  purgeTrash(caller: PoSpaceCaller, entryId: string, signal: AbortSignal): Promise<void>;
  /** Evaluates whether a target session is eligible to read/author a specific Space item for the verified requester. */
  checkSessionEligibility(
    requester: PoSpaceCaller,
    spaceId: string,
    path: string,
    target: PoSpaceSessionTarget,
    signal: AbortSignal,
  ): Promise<PoSpaceSessionEligibility>;
  /** Resolves a Space location for a session-scoped read/author operation after checking principal + audience eligibility. */
  resolveForSession(
    requester: PoSpaceCaller,
    spaceId: string,
    path: string,
    target: PoSpaceSessionTarget,
    signal: AbortSignal,
  ): Promise<{ readonly location: PoSpaceLocation; readonly info: PoSpaceInfo } | undefined>;
  /** Resolves a private personal-in-space partition for an authenticated caller, failing closed when disabled, revoked, or unsupported. */
  resolvePartition?(
    caller: PoSpaceCaller,
    target: PoSpacePartitionTarget,
    signal: AbortSignal,
  ): Promise<PoSpacePartitionLocation | undefined>;
  /** Evaluates whether a target session is eligible to access a personal-in-space partition item. */
  checkPartitionSessionEligibility?(
    requester: PoSpaceCaller,
    target: PoSpacePartitionTarget,
    path: string,
    sessionTarget: PoSpaceSessionTarget,
    signal: AbortSignal,
  ): Promise<PoSpaceSessionEligibility>;
  /** Resolves a personal-in-space partition for a session-scoped operation after verifying caller, parent incarnation, and private audience. */
  resolvePartitionForSession?(
    requester: PoSpaceCaller,
    target: PoSpacePartitionTarget,
    path: string,
    sessionTarget: PoSpaceSessionTarget,
    signal: AbortSignal,
  ): Promise<{ readonly location: PoSpacePartitionLocation; readonly info: PoSpaceInfo } | undefined>;
  /** Returns the unregister; dispose it with the provider's fiber. */
  registerProvider(provider: PoSpaceProvider): () => void;
  /**
   * Tells Space who owns this host, as its auth plugin knows it. Read on every call, so a hub claimed later counts
   * at once. The owner keeps the host's own Personal folder with local callers; every other person gets a Personal
   * of their own. Returns the undo.
   */
  setOwner(owner: () => { readonly issuer: string; readonly subject: string } | undefined): () => void;
}

/** Host-scope contract: po-space provides it; artifacts and auth plugins read it when it is there. */
export const PO_SPACE_CONTRACT = defineServiceContract<PoSpaceService>()(PO_SPACE_SERVICE, {
  scope: 'host',
  description: 'Resolve the personal space and provider-added spaces a caller may keep files in.',
});

export interface PoSpaceDiscoverableSession {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly state: 'running' | 'waiting' | 'idle';
  readonly workspaceId?: string;
  readonly target: PoSpaceSessionTarget;
}

export interface PoSpaceSessionDirectory {
  /** Lists only sessions this verified caller is authorized to discover on this host. */
  listForCaller(caller: PoSpaceCaller, signal: AbortSignal): Promise<readonly PoSpaceDiscoverableSession[]>;
  /** Resolves one session's starter and current audience server-side for this verified caller, or undefined if not found/unauthorized. */
  resolveTarget(
    caller: PoSpaceCaller,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<PoSpaceSessionTarget | undefined>;
}

export const PO_SPACE_SESSIONS_SERVICE = 'po/spaceSessions';

export const PO_SPACE_SESSIONS_CONTRACT = defineServiceContract<PoSpaceSessionDirectory>()(PO_SPACE_SESSIONS_SERVICE, {
  scope: 'host',
  description: 'Discoverable host sessions and server-side session starter/audience lookup for Space eligibility.',
});
