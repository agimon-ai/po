/** One saved secret as the settings page sees it: its name and history, never its value. */
export interface VaultEntrySummary {
  namespace: string;
  key: string;
  revision: number;
  /** Milliseconds since the epoch. */
  updatedAt: number;
}

/** A listed secret and where it lives: on this device, or shared with the signed-in account. */
export interface VaultSettingsEntry extends VaultEntrySummary {
  sourceId?: string;
  holder?: 'device' | 'account' | 'member' | 'org';
  holderId?: string;
  inherited?: boolean;
  /** Next effective record if this row is reset. No value or pending action is returned. */
  afterReset?: Pick<VaultSettingsEntry, 'sourceId' | 'holder' | 'holderId' | 'revision'>;
  pendingRemoval?: VaultPendingRemoval;
  shared: boolean;
}

/**
 * Where the device's data-encryption key lives, matching `VaultStatus.backend`; `closed` until something
 * first opens it; `account` on a host with no device vault, where every secret lives in the account.
 */
export type VaultProtection = 'keyring' | 'file' | 'closed' | 'account';

/** `GET /api/plugins/vault/entries`. */
export interface VaultSettingsSnapshot {
  /** Older hosts omit this hint. The server rechecks authority for each mutation. */
  canManageVault?: boolean;
  environmentId?: string;
  protection: VaultProtection;
  /** Hosted member and org partitions, absent on computers. */
  cloud?: { owner: 'member' | 'org'; canManage: boolean };
  /** Only local rows in the selected environment are known. */
  accountOffline?: boolean;
  /** True when the host can reach a signed-in account, so the page offers sharing. */
  account: boolean;
  entries: VaultSettingsEntry[];
}

/** A layer as settings name it: owner, environment and its rank in the chain (1 highest). */
export interface VaultLayerView {
  rank: number;
  owner: 'profile' | 'user' | 'workspace' | 'host';
  environment: 'current' | 'default';
}

/** Which layer view a `/entries/layers` request reads or writes. */
export interface VaultLayerScopeRequest {
  environmentId: string;
  workspaceId?: string;
  profileKey?: string;
  layer: Omit<VaultLayerView, 'rank'>;
  namespace: string;
}

/** One name as seen from a layer: the layer that answers it, and whether a mask hides it. */
export interface VaultLayerEntry {
  key: string;
  sourceLayer: VaultLayerView;
  inherited: boolean;
  masked: boolean;
  revision: number;
}

/** `GET /api/plugins/vault/entries/layers/options`: what each picker level can offer on this host. */
export interface VaultLayerOptions {
  environments: { id: string; label: string }[];
  workspaces: { id: string; label: string }[];
  profiles: { key: string; label: string }[];
  /** True when the signed-in person's own layer is reachable. */
  user: boolean;
}

/** `GET /api/plugins/vault/entries/layers`. Values never leave the host. */
export interface VaultLayersSnapshot {
  layer: VaultLayerView;
  layers: VaultLayerView[];
  namespace: string;
  entries: VaultLayerEntry[];
}

/** `PUT /api/plugins/vault/entries`: add with `expectRevision: null`, replace with the revision the page saw. */
export interface VaultPutRequest {
  environmentId?: string;
  namespace: string;
  key: string;
  /** Saved as text, or parsed as JSON when it starts with `{` or `[`. */
  text: string;
  expectRevision: number | null;
  /** Which side to write: the account's shared entries, or this device. */
  shared: boolean;
}

/** `POST /api/plugins/vault/entries/move`: copies the entry to the other side, then removes it here. */
export interface VaultMoveRequest {
  environmentId?: string;
  namespace: string;
  key: string;
  /** The revision the page saw on the side the entry leaves. */
  revision: number;
  /** Where the entry goes: `true` shares it with the account, `false` keeps it on this device only. */
  shared: boolean;
}

/** A refused request: what to change, and which field it belongs to when there is one. */
export interface VaultSettingsFailure {
  error: string;
  field?: 'namespace' | 'key' | 'value' | 'form';
}

export type VaultDialog =
  | { kind: 'add' }
  | { kind: 'replace'; entry: VaultSettingsEntry }
  | { kind: 'remove'; entry: VaultSettingsEntry }
  /** Moves the entry to the other side: shared entries come back to this device, device entries go to the account. */
  | { kind: 'move'; entry: VaultSettingsEntry };

export interface VaultSecretDraft {
  namespace: string;
  key: string;
  value: string;
}

export type VaultDraftField = keyof VaultSecretDraft;

export interface VaultSettingsViewProps {
  environmentId?: string;
  environmentLabel?: string;
  canManage?: boolean;
  onSelectEnvironment?: (id: string, label?: string) => void;
  onUndo?: (entry: VaultSettingsEntry) => void;
  notice?: string;
  /** Undefined while the first snapshot is loading. */
  protection?: VaultProtection;
  cloud?: { owner: 'member' | 'org'; canManage: boolean };
  onOwnerChange?: (owner: 'member' | 'org') => void;
  /** Only local rows in the selected environment are known. */
  accountOffline?: boolean;
  /** True when this host is signed in to an account, so the page offers sharing. */
  account?: boolean;
  /** Undefined while the first list is loading. */
  entries?: VaultSettingsEntry[];
  /** A load that failed, in plain words. */
  error?: string;
  query: string;
  dialog?: VaultDialog;
  draft: VaultSecretDraft;
  /** Whether a new secret goes to the account instead of this device. */
  shareNew: boolean;
  /** A rejected draft: which field, and what to change. `form` covers conflicts. */
  draftError?: { field: VaultDraftField | 'form'; message: string };
  /** A save, remove or move is in flight. */
  busy?: boolean;
  /** Stories only: the row whose menu is drawn open. */
  openMenu?: string;
  onQueryChange: (query: string) => void;
  onAdd: () => void;
  onReplace: (entry: VaultSettingsEntry) => void;
  onRemove: (entry: VaultSettingsEntry) => void;
  onMove: (entry: VaultSettingsEntry) => void;
  onDraftChange: (field: VaultDraftField, value: string) => void;
  onShareNewChange: (shared: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onRetry: () => void;
}

export type VaultExplorerSection = 'secrets' | 'variables' | 'settings' | 'access';

export interface VaultExplorerSlotState {
  readonly section: VaultExplorerSection;
  readonly secretCount?: number;
  readonly busy?: boolean;
  onSectionChange(section: VaultExplorerSection): void;
}

/** The vault.environment slot browses Settings only. Selecting a profile never switches a session. */
export interface VaultEnvironmentSlotProps {
  readonly explorer?: VaultExplorerSlotState;
  readonly query: string;
  onQueryChange(query: string): void;
  /** Undefined when the fill unmounts: Vault then supplies its own search. */
  onViewChange(view: 'browse' | 'detail' | undefined): void;
  readonly environmentId: string;
  onSelectEnvironment(environmentId: string, label?: string): void;
  readonly canManage: boolean;
  request(input: string, init?: RequestInit): Promise<Response>;
  requestWithStepUp(input: string, init?: RequestInit): Promise<Response>;
}

/** Opaque operation identifier, never a substitute for host owner authentication. */
export interface VaultPendingRemoval {
  id: string;
  undoUntil: number;
}

export interface VaultRemovalAction {
  environmentId: string;
  id: string;
  namespace: string;
  key: string;
  revision: number;
}
