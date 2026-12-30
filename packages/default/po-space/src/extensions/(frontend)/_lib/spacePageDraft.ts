import { Store } from '@tanstack/store';

import { isValidSha256Hex } from './spaceSha256';

export type SpacePageDraftStatus =
  | 'loading'
  | 'clean'
  | 'dirty'
  | 'saving'
  | 'conflict'
  | 'missing'
  | 'denied'
  | 'read_only'
  | 'error';

export type SpaceDraftFailedOp = 'load' | 'save';

export type BeginSaveRefusalReason = 'not_found' | 'read_only' | 'missing_sha256' | 'invalid_status';

export interface SpacePageDraftEntry {
  readonly key: string;
  readonly hostId: string;
  readonly spaceId: string;
  readonly path: string;
  readonly status: SpacePageDraftStatus;
  readonly failedOp?: SpaceDraftFailedOp;
  readonly text: string;
  readonly baseText: string;
  readonly baseSha256?: string;
  readonly revision?: string;
  readonly lastWrittenRevision?: string;
  readonly activationGeneration: number;
  readonly draftVersion: number;
  readonly submittedVersion?: number;
  readonly errorMessage?: string;
  readonly readOnlyReason?: string;
  readonly ownerKey?: string | null;
}

export interface SpacePageDraftState {
  readonly entries: Readonly<Record<string, SpacePageDraftEntry>>;
  readonly nextGeneration?: number;
  readonly cloudOwnerKey?: string | null;
}

export type SpacePageDraftStore = Store<SpacePageDraftState>;

function allocateGeneration(state: SpacePageDraftState, existing?: SpacePageDraftEntry): number {
  return Math.max(state.nextGeneration ?? 1, (existing?.activationGeneration ?? 0) + 1);
}

export function spaceDraftKey(hostId: string, spaceId: string, path: string): string {
  return `${hostId}\n${spaceId}\n${path}`;
}

/** Normalizes ISO timestamps and epoch-ms numbers to one canonical revision string. */
export function spaceRevisionKey(modifiedAt: string | number, size: number): string {
  const ms = typeof modifiedAt === 'number' ? modifiedAt : Date.parse(modifiedAt);
  return `${Number.isFinite(ms) ? ms : String(modifiedAt)}:${size}`;
}

export function createSpacePageDraftStore(): SpacePageDraftStore {
  return new Store<SpacePageDraftState>({ entries: {}, nextGeneration: 1, cloudOwnerKey: null });
}

export const spacePageDraftStore: SpacePageDraftStore = createSpacePageDraftStore();

export function hasLocalDraftChanges(entry: SpacePageDraftEntry | undefined): boolean {
  if (!entry) return false;
  return entry.text !== entry.baseText;
}

export function isSpaceDraftDirty(entry: SpacePageDraftEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.status === 'dirty' || entry.status === 'saving' || entry.status === 'conflict') {
    return true;
  }
  if (
    entry.status === 'missing' ||
    entry.status === 'denied' ||
    entry.status === 'read_only' ||
    entry.status === 'error'
  ) {
    return hasLocalDraftChanges(entry);
  }
  return false;
}

export function hasAnyDirtySpaceDraft(state: SpacePageDraftState): boolean {
  return Object.values(state.entries).some(isSpaceDraftDirty);
}

export function getSpaceDraft(
  state: SpacePageDraftState,
  hostId: string,
  spaceId: string,
  path: string,
): SpacePageDraftEntry | undefined {
  return state.entries[spaceDraftKey(hostId, spaceId, path)];
}

/**
 * Synchronizes the Po Cloud account owner for drafts scoped to `scopedHostId` (e.g. `PO_CLOUD_HOST_ID`).
 * Any owner change (including sign-out to `null`) purges entries on `scopedHostId` and bumps
 * `nextGeneration` monotonically while leaving local-computer drafts on other hosts untouched.
 */
export function syncDraftOwner(
  store: SpacePageDraftStore,
  nextOwnerKey: string | null | undefined,
  scopedHostId: string,
): boolean {
  const normalized = nextOwnerKey ?? null;
  let changed = false;
  store.setState((state) => {
    const prevOwner = state.cloudOwnerKey ?? null;
    if (prevOwner === normalized) return state;
    changed = true;
    const nextEntries: Record<string, SpacePageDraftEntry> = {};
    for (const [k, entry] of Object.entries(state.entries)) {
      if (entry.hostId !== scopedHostId) {
        nextEntries[k] = entry;
      }
    }
    return {
      ...state,
      entries: nextEntries,
      nextGeneration: (state.nextGeneration ?? 1) + 1,
      cloudOwnerKey: normalized,
    };
  });
  return changed;
}

export function isDraftOwnerCurrent(
  store: SpacePageDraftStore,
  hostId: string,
  scopedHostId: string,
  expectedOwnerKey: string | null | undefined,
): boolean {
  if (hostId !== scopedHostId) return true;
  return (store.state.cloudOwnerKey ?? null) === (expectedOwnerKey ?? null);
}

/**
 * Starts a document load. Preserves any existing dirty/conflict/dirty-missing draft buffer so remounts
 * and background polls never clobber unsaved edits.
 */
export function beginDraftLoad(
  store: SpacePageDraftStore,
  input: {
    hostId: string;
    spaceId: string;
    path: string;
    revision?: string;
    ownerKey?: string | null;
    forceFresh?: boolean;
  },
): { key: string; generation: number; hasUnsavedDraft: boolean } {
  const key = spaceDraftKey(input.hostId, input.spaceId, input.path);
  let generation = 1;
  let hasUnsavedDraft = false;

  store.setState((state) => {
    const existing = state.entries[key];
    generation = allocateGeneration(state, existing);
    hasUnsavedDraft = !input.forceFresh && isSpaceDraftDirty(existing);
    if (existing && hasUnsavedDraft) {
      return {
        ...state,
        nextGeneration: generation + 1,
        entries: {
          ...state.entries,
          [key]: {
            ...existing,
            activationGeneration: generation,
            ...(input.ownerKey !== undefined ? { ownerKey: input.ownerKey } : {}),
          },
        },
      };
    }
    return {
      ...state,
      nextGeneration: generation + 1,
      entries: {
        ...state.entries,
        [key]: {
          key,
          hostId: input.hostId,
          spaceId: input.spaceId,
          path: input.path,
          status: 'loading',
          failedOp: undefined,
          text: existing?.text ?? '',
          baseText: existing?.baseText ?? '',
          baseSha256: input.forceFresh ? undefined : existing?.baseSha256,
          revision: input.revision ?? existing?.revision,
          lastWrittenRevision: existing?.lastWrittenRevision,
          activationGeneration: generation,
          draftVersion: input.forceFresh ? 0 : (existing?.draftVersion ?? 0),
          ownerKey: input.ownerKey !== undefined ? input.ownerKey : existing?.ownerKey,
        },
      },
    };
  });

  return { key, generation, hasUnsavedDraft };
}

/**
 * Completes a document load for `generation`. Stale generations are ignored.
 * If the entry is dirty, compares `baseSha256` against the loaded hash and flags `conflict`
 * without overwriting the user's buffer.
 */
export function completeDraftLoad(
  store: SpacePageDraftStore,
  key: string,
  generation: number,
  loaded: { text: string; baseSha256: string; revision?: string },
): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current || current.activationGeneration !== generation) return state;
    if (!isValidSha256Hex(loaded.baseSha256)) {
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...current,
            status: 'error',
            failedOp: 'load',
            errorMessage: undefined,
          },
        },
      };
    }

    if (isSpaceDraftDirty(current)) {
      const diverged = current.baseSha256 !== undefined && current.baseSha256 !== loaded.baseSha256;
      const nextStatus: SpacePageDraftStatus = diverged
        ? 'conflict'
        : current.status === 'denied' || current.status === 'read_only'
          ? 'dirty'
          : current.status;
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...current,
            status: nextStatus,
            failedOp: undefined,
            baseSha256: current.baseSha256 ?? loaded.baseSha256,
            revision: loaded.revision ?? current.revision,
            errorMessage: undefined,
          },
        },
      };
    }

    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          status: 'clean',
          failedOp: undefined,
          text: loaded.text,
          baseText: loaded.text,
          baseSha256: loaded.baseSha256,
          revision: loaded.revision ?? current.revision,
          errorMessage: undefined,
          readOnlyReason: undefined,
        },
      },
    };
  });
}

export function failDraftLoad(
  store: SpacePageDraftStore,
  key: string,
  generation: number,
  failure: { status?: number; code?: string; message?: string },
): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current || current.activationGeneration !== generation) return state;
    if (failure.code === 'not_found' || failure.status === 404) {
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...current,
            status: 'missing',
            failedOp: 'load',
            errorMessage: undefined,
          },
        },
      };
    }
    if (failure.code === 'read_only') {
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...current,
            status: 'read_only',
            failedOp: 'load',
            errorMessage: undefined,
          },
        },
      };
    }
    if (failure.code === 'denied' || failure.status === 401 || failure.status === 403) {
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...current,
            status: 'denied',
            failedOp: 'load',
            errorMessage: undefined,
          },
        },
      };
    }
    if (failure.code === 'too_large' || failure.code === 'invalid_utf8') {
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...current,
            status: 'error',
            failedOp: 'load',
            readOnlyReason: failure.message ?? failure.code,
            errorMessage: undefined,
          },
        },
      };
    }
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          status: isSpaceDraftDirty(current) ? current.status : 'error',
          failedOp: 'load',
          errorMessage: undefined,
        },
      },
    };
  });
}

/** Seeds a freshly created page as clean with its exact content SHA-256 and revision. */
export function seedCreatedDraft(
  store: SpacePageDraftStore,
  input: {
    hostId: string;
    spaceId: string;
    path: string;
    text: string;
    baseSha256: string;
    revision?: string;
    ownerKey?: string | null;
  },
): string {
  const key = spaceDraftKey(input.hostId, input.spaceId, input.path);
  store.setState((state) => {
    const existing = state.entries[key];
    const generation = allocateGeneration(state, existing);
    return {
      ...state,
      nextGeneration: generation + 1,
      entries: {
        ...state.entries,
        [key]: {
          key,
          hostId: input.hostId,
          spaceId: input.spaceId,
          path: input.path,
          status: 'clean',
          failedOp: undefined,
          text: input.text,
          baseText: input.text,
          baseSha256: input.baseSha256,
          revision: input.revision,
          lastWrittenRevision: input.revision,
          activationGeneration: generation,
          draftVersion: 0,
          ownerKey: input.ownerKey,
        },
      },
    };
  });
  return key;
}

export function editDraftText(store: SpacePageDraftStore, key: string, nextText: string): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current || current.readOnlyReason) return state;
    if (current.status === 'loading' || current.status === 'denied' || current.status === 'read_only') {
      return state;
    }
    if (!isValidSha256Hex(current.baseSha256)) {
      return state;
    }
    const nextVersion = current.draftVersion + 1;
    const nextStatus: SpacePageDraftStatus =
      current.status === 'conflict' || current.status === 'missing' || current.status === 'saving'
        ? current.status
        : nextText === current.baseText
          ? 'clean'
          : 'dirty';
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          text: nextText,
          draftVersion: nextVersion,
          status: nextStatus,
          failedOp: nextStatus === 'dirty' || nextStatus === 'clean' ? undefined : current.failedOp,
          errorMessage: undefined,
        },
      },
    };
  });
}

export type BeginSaveResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly baseSha256: string;
      readonly submittedVersion: number;
      readonly generation: number;
    }
  | { readonly ok: false; readonly reason: BeginSaveRefusalReason };

/**
 * Transitions a draft into `saving`. Refuses to authorize an update PUT unless the entry is
 * in an editable state and carries a valid 64-hex `baseSha256`.
 */
export function beginDraftSave(store: SpacePageDraftStore, key: string): BeginSaveResult {
  const current = store.state.entries[key];
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.readOnlyReason) return { ok: false, reason: 'read_only' };
  if (
    current.status === 'conflict' ||
    current.status === 'missing' ||
    current.status === 'denied' ||
    current.status === 'read_only' ||
    current.status === 'loading' ||
    current.status === 'saving'
  ) {
    return { ok: false, reason: 'invalid_status' };
  }
  if (!isValidSha256Hex(current.baseSha256)) {
    return { ok: false, reason: 'missing_sha256' };
  }
  const submittedVersion = current.draftVersion;
  const generation = current.activationGeneration;
  store.setState((state) => {
    const entry = state.entries[key];
    if (!entry) return state;
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...entry,
          status: 'saving',
          failedOp: undefined,
          submittedVersion,
          errorMessage: undefined,
        },
      },
    };
  });
  return {
    ok: true,
    text: current.text,
    baseSha256: current.baseSha256,
    submittedVersion,
    generation,
  };
}

/**
 * Applies a save acknowledgement. If the user typed newer edits while the save was in flight
 * (`draftVersion > submittedVersion`), updates `baseSha256` and `lastWrittenRevision` while
 * keeping `status: 'dirty'` and preserving the newer text.
 */
export function completeDraftSave(
  store: SpacePageDraftStore,
  key: string,
  generation: number,
  submittedVersion: number,
  saved: { savedText: string; sha256: string; revision?: string },
): { hasNewerEdits: boolean } {
  let hasNewerEdits = false;
  store.setState((state) => {
    const current = state.entries[key];
    if (!current || current.activationGeneration !== generation) return state;
    hasNewerEdits = current.draftVersion > submittedVersion;
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          baseText: saved.savedText,
          baseSha256: saved.sha256,
          revision: saved.revision ?? current.revision,
          lastWrittenRevision: saved.revision ?? current.lastWrittenRevision,
          submittedVersion: undefined,
          status: hasNewerEdits ? 'dirty' : 'clean',
          failedOp: undefined,
          errorMessage: undefined,
        },
      },
    };
  });
  return { hasNewerEdits };
}

export function failDraftSave(
  store: SpacePageDraftStore,
  key: string,
  generation: number,
  failure: { status?: number; code?: string; message?: string },
): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current || current.activationGeneration !== generation) return state;
    const nextStatus: SpacePageDraftStatus =
      failure.code === 'conflict' || failure.status === 409
        ? 'conflict'
        : failure.code === 'not_found' || failure.status === 404
          ? 'missing'
          : failure.code === 'read_only'
            ? 'read_only'
            : failure.code === 'denied' || failure.status === 401 || failure.status === 403
              ? 'denied'
              : 'error';
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          status: nextStatus,
          failedOp: 'save',
          submittedVersion: undefined,
          errorMessage: undefined,
        },
      },
    };
  });
}

/** Transitions an existing entry to `denied` or `read_only` while preserving any unsaved text. */
export function markDraftAccessState(store: SpacePageDraftStore, key: string, status: 'denied' | 'read_only'): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current || current.status === status) return state;
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          status,
          submittedVersion: undefined,
          errorMessage: undefined,
        },
      },
    };
  });
}

/**
 * Reconciles a listing poll revision (`${modifiedAt}:${size}`) against the draft store.
 * - Ignores our own write echo (`remoteRevision === lastWrittenRevision`).
 * - Transitions to `missing` when the file disappears remotely (never drops dirty text).
 * - Transitions dirty drafts to `conflict` when the remote revision changes.
 * - Returns `'reload'` for clean drafts when the remote revision changed.
 */
export function reconcileListingRevision(
  store: SpacePageDraftStore,
  key: string,
  remoteRevision: string | undefined,
): 'unchanged' | 'reload' | 'conflict' | 'missing' {
  const current = store.state.entries[key];
  if (!current || current.status === 'loading') return 'unchanged';

  if (remoteRevision === undefined) {
    if (current.status === 'missing') return 'missing';
    store.setState((state) => {
      const entry = state.entries[key];
      if (!entry) return state;
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...entry,
            status: 'missing',
            failedOp: undefined,
            errorMessage: undefined,
          },
        },
      };
    });
    return 'missing';
  }

  if (remoteRevision === current.lastWrittenRevision) {
    if (current.revision !== remoteRevision) {
      store.setState((state) => {
        const entry = state.entries[key];
        if (!entry) return state;
        return {
          ...state,
          entries: {
            ...state.entries,
            [key]: { ...entry, revision: remoteRevision },
          },
        };
      });
    }
    return 'unchanged';
  }

  if (current.revision !== undefined && remoteRevision === current.revision) {
    return 'unchanged';
  }

  if (isSpaceDraftDirty(current)) {
    store.setState((state) => {
      const entry = state.entries[key];
      if (!entry) return state;
      return {
        ...state,
        entries: {
          ...state.entries,
          [key]: {
            ...entry,
            status: 'conflict',
            failedOp: undefined,
            errorMessage: undefined,
          },
        },
      };
    });
    return 'conflict';
  }

  return 'reload';
}

/** Explicitly accepts the latest remote text and digest (conflict -> clean). */
export function reloadDraftFromRemote(
  store: SpacePageDraftStore,
  key: string,
  remote: { text: string; baseSha256: string; revision?: string },
): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current) return state;
    const generation = allocateGeneration(state, current);
    return {
      ...state,
      nextGeneration: generation + 1,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          status: 'clean',
          failedOp: undefined,
          text: remote.text,
          baseText: remote.text,
          baseSha256: remote.baseSha256,
          revision: remote.revision ?? current.revision,
          activationGeneration: generation,
          errorMessage: undefined,
          readOnlyReason: undefined,
        },
      },
    };
  });
}

/** Re-bases `baseSha256` onto the latest remote version while keeping the user's draft text. */
export function rebaseDraftForKeepMine(
  store: SpacePageDraftStore,
  key: string,
  latest: { baseSha256: string; revision?: string },
): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current) return state;
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          baseSha256: latest.baseSha256,
          revision: latest.revision ?? current.revision,
          status: 'dirty',
          failedOp: undefined,
          errorMessage: undefined,
        },
      },
    };
  });
}

/**
 * Discards local edits. For `conflict`, `missing`, `denied`, `read_only`, or unverified entries,
 * invalidates and deletes the stale entry so the caller reloads verified latest remote state
 * instead of marking obsolete `baseText` clean.
 */
export function discardDraft(store: SpacePageDraftStore, key: string): void {
  store.setState((state) => {
    const current = state.entries[key];
    if (!current) return state;
    if (
      current.status === 'missing' ||
      current.status === 'conflict' ||
      current.status === 'denied' ||
      current.status === 'read_only' ||
      !isValidSha256Hex(current.baseSha256)
    ) {
      const next = { ...state.entries };
      delete next[key];
      return {
        ...state,
        nextGeneration: (state.nextGeneration ?? 1) + 1,
        entries: next,
      };
    }
    return {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          ...current,
          text: current.baseText,
          status: 'clean',
          failedOp: undefined,
          errorMessage: undefined,
        },
      },
    };
  });
}

export function clearDraft(store: SpacePageDraftStore, key: string): void {
  store.setState((state) => {
    if (!(key in state.entries)) return state;
    const next = { ...state.entries };
    delete next[key];
    return {
      ...state,
      nextGeneration: (state.nextGeneration ?? 1) + 1,
      entries: next,
    };
  });
}
