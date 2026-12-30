import type { EntryId } from '@agimon-ai/po-agent';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { Entry } from '@agimon-ai/po-core/piExtensionSupport';
import type { PiExtensionRuntime } from '@agimon-ai/po-core/piExtensionSupport';
import { durableEntriesNewestFirst } from '@agimon-ai/po-core/piExtensionSupport';
import { SessionManager, sessionEntryToContextMessages, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { Context, Effect, References } from 'effect';

import {
  fromPiSessionEntry,
  toPiSessionHeader,
  toPiSessionEntries,
  toPiSessionEntry,
  type PiSessionHeaderInput,
} from '../piSessionEntries';
import { boundaryEntryId } from './hostHelpers';

// Durable Pi payloads are primitives, arrays and records. Serialization can drop
// properties or coerce values, falsely acknowledging a different pending write.
function sameMirrorData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
  const prototype = Object.getPrototypeOf(left);
  if (prototype !== Object.getPrototypeOf(right)) return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
  } else if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = (value: object) =>
    Reflect.ownKeys(value).filter((key) => Object.prototype.propertyIsEnumerable.call(value, key));
  const own = keys(left);
  return (
    own.length === keys(right).length &&
    own.every(
      (key) =>
        Object.prototype.propertyIsEnumerable.call(right, key) &&
        sameMirrorData(Reflect.get(left, key), Reflect.get(right, key)),
    )
  );
}

// Projection drops native head markers. Check only newly committed records, not the opening window.
export async function hasNewPiMarker(
  runtime: PiExtensionRuntime,
  after: number,
  entries: readonly Entry[],
): Promise<boolean> {
  const last = entries.findLast((entry) => entry.type === 'message' && entry.seq > after);
  if (!last) return false;
  let cursor: Parameters<PiExtensionRuntime['scanEntries']>[2];
  do {
    const page = await runtime.scanEntries(
      { minEntryId: (after + 1) as EntryId, maxEntryId: last.seq as EntryId },
      128,
      cursor,
      BACKGROUND_CONTEXT,
    );
    if (page.items.some((raw) => raw.kind === 'po.entry' && raw.head === raw.id)) return true;
    cursor = page.next;
  } while (cursor);
  return false;
}

/** Read suffix candidates until the latest compaction's retained boundary is proven. */
export async function readPiWindow(runtime: PiExtensionRuntime): Promise<{
  entries: Entry[];
  leafId: string | null;
  contextTokens: number | null;
  servedWindow?: import('@agimon-ai/po-core/piExtensionSupport').ServedWindow | null;
}> {
  const state = await runtime.readResumeStatistics();
  const pinned = new Map<string, Extract<Entry, { type: 'custom' }>>();
  for (const entry of await runtime.readCustomSnapshots())
    if (entry.type === 'custom' && typeof entry.customType === 'string')
      pinned.set(entry.customType, entry as unknown as Extract<Entry, { type: 'custom' }>);
  const contextTokens = state?.contextTokens ?? null;
  let first = state?.complete ? (state.firstPiEntry ?? undefined) : undefined;
  const hasBoundary = state?.complete ? state.hasContextBoundary : await runtime.hasHeadMarker();
  // Native compactions store their retained entry directly. Validate against the suffix
  // before skipping discovery; nested or legacy boundaries still need the walker.
  const indexed = hasBoundary ? await runtime.latestNativeCompaction?.() : undefined;
  let suffix: Entry[] | undefined;
  if (indexed) {
    const { entries } = await runtime.readEntriesFrom(indexed.start);
    const boundaries = entries.filter((entry) => entry.type === 'compaction');
    const marker = boundaries[0];
    if (
      boundaries.length === 1 &&
      marker?.seq === indexed.marker &&
      marker.firstKeptEntryId === String(indexed.start) &&
      entries[0]?.id === marker.firstKeptEntryId &&
      toPiSessionEntry(marker, marker.firstKeptEntryId)
    )
      suffix = entries;
  }
  if (!suffix && !state?.complete && hasBoundary) {
    // Legacy canonical compactions still need their first representable context entry. This restores no feature metadata.
    let cursor: Parameters<PiExtensionRuntime['scanEntries']>[2];
    let parentId: string | null = null;
    do {
      const page = await runtime.scanEntries({ order: 'ascending' }, 1, cursor, BACKGROUND_CONTEXT);
      for (const entry of projectDurableEntries(page.items, parentId)) {
        if (toPiSessionEntry(entry, entry.type === 'compaction' ? entry.firstKeptEntryId : undefined)) {
          first = { id: entry.id, seq: entry.seq };
          break;
        }
      }
      if (first) break;
      parentId = page.items.at(-1) ? String(page.items.at(-1)!.id) : parentId;
      cursor = page.next;
    } while (cursor);
  }
  // Po context markers start native context at themselves (`head` is their own id) and carry their
  // retained tail in `model`. Projection drops `head`, so note them on the raw pages.
  const markers = new Map<number, number>();
  // Boundary discovery can cross into large discarded tool results. Limit over-read,
  // not history: the shared scanner follows every cursor until the boundary is proven.
  const boundaryPageSize = 32;
  const scan = () =>
    durableEntriesNewestFirst(async (query, limit, cursor, context) => {
      const page = await runtime.scanEntries(query, Math.min(limit, boundaryPageSize), cursor, context);
      for (const raw of page.items)
        if (raw.kind === 'po.entry' && raw.head === raw.id) markers.set(Number(raw.id), (raw.model?.length ?? 1) - 1);
      return page;
    }, BACKGROUND_CONTEXT);
  type Boundary = { compactionId: string; seq: number; id?: string; remaining: number };
  let pending: Boundary[] = [];
  const resolved = new Map<string, string>();
  let latest: { id: string; seq: number } | undefined;
  let start: number | undefined;
  // Only context boundaries require a suffix walk. Pins and measurements are never reconstructed from history.
  if (!suffix && hasBoundary) {
    for await (const entry of scan()) {
      const converted = toPiSessionEntry(
        entry,
        entry.type === 'compaction'
          ? (entry.firstKeptEntryId ?? (first !== undefined && entry.seq > first.seq ? first.id : undefined))
          : undefined,
      );
      for (const boundary of pending) {
        if (boundary.id !== undefined ? entry.id !== boundary.id : converted === undefined) continue;
        if (boundary.id === undefined && boundary.remaining > 0)
          boundary.remaining -= sessionEntryToContextMessages(converted!).length;
        if (boundary.id === undefined && boundary.remaining > 0) continue;
        resolved.set(boundary.compactionId, entry.id);
        if (boundary.compactionId === latest?.id) start = Math.min(entry.seq, latest.seq);
      }
      pending = pending.filter((boundary) => !resolved.has(boundary.compactionId));
      if (start !== undefined) pending = pending.filter((boundary) => boundary.seq >= start!);
      if (start !== undefined && entry.seq < start && pending.length === 0) break;
      // The newest marker bounds the window like a compaction, but stays a message for Pi.
      const retained = latest === undefined ? markers.get(entry.seq) : undefined;
      if (retained !== undefined && entry.type === 'message') {
        latest = { id: entry.id, seq: entry.seq };
        if (retained === 0) start = entry.seq;
        else pending.push({ compactionId: entry.id, seq: entry.seq, remaining: retained });
        continue;
      }
      if (entry.type !== 'compaction' || converted === undefined || (start !== undefined && entry.seq < start))
        continue;
      latest ??= { id: entry.id, seq: entry.seq };
      if (entry.firstKeptEntryId === entry.id) {
        resolved.set(entry.id, entry.id);
        if (entry.id === latest.id) start = entry.seq;
      } else {
        pending.push({
          compactionId: entry.id,
          seq: entry.seq,
          ...(entry.firstKeptEntryId === undefined ? {} : { id: entry.firstKeptEntryId }),
          remaining: entry.retainedTail.length,
        });
      }
    }
  }
  // Like the full converter, an overlong retained tail falls back to the first Pi entry.
  for (const boundary of pending) {
    if (boundary.id !== undefined || first === undefined) continue;
    resolved.set(boundary.compactionId, first.id);
    if (boundary.compactionId === latest?.id) start = Math.min(first.seq, latest.seq);
  }
  // Without a representable compaction there is no historical cut to apply.
  const window =
    suffix ??
    (await runtime.readEntriesFrom(start ?? 0)).entries.map((entry) =>
      entry.type === 'compaction' && resolved.has(entry.id)
        ? { ...entry, firstKeptEntryId: resolved.get(entry.id)! }
        : entry,
    );
  const ids = new Set(window.map((entry) => entry.id));
  const olderPins = [...pinned.values()].filter((entry) => !ids.has(entry.id)).sort((a, b) => a.seq - b.seq);
  let parentId: string | null = null;
  const entries = [...olderPins, ...window].map((entry, index) => {
    const next = index <= olderPins.length ? { ...entry, parentId } : entry;
    parentId = next.id;
    return next;
  });
  return { entries, leafId: window.at(-1)?.id ?? null, contextTokens, servedWindow: state?.servedWindow ?? null };
}

/** The Pi 1.3 private transition also used by SessionManager's own branch rewrite. */
function replacePiEntries(manager: SessionManager, entries: readonly SessionEntry[]): void {
  const internal = manager as unknown as { fileEntries: unknown[]; _buildIndex(): void };
  if (!Array.isArray(internal.fileEntries) || typeof internal._buildIndex !== 'function')
    throw new Error("Pi's SessionManager no longer exposes fileEntries/_buildIndex; the window bridge must be updated");
  internal.fileEntries = [manager.getHeader(), ...entries];
  internal._buildIndex();
}

/** Drop summarized payloads, keeping the latest older custom state for each type. */
function windowPiEntries(entries: readonly SessionEntry[]): SessionEntry[] {
  const compaction = entries.findLast((entry) => entry.type === 'compaction');
  if (compaction === undefined) return [...entries];
  const boundary = entries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
  if (boundary <= 0) return [...entries];
  const pinned = new Map<string, SessionEntry>();
  for (const entry of entries.slice(
    0,
    Math.min(
      boundary,
      entries.findIndex((item) => item.id === compaction.id),
    ),
  )) {
    if (entry.type === 'custom') {
      pinned.delete(entry.customType);
      pinned.set(entry.customType, entry);
    }
  }
  const start = Math.min(
    boundary,
    entries.findIndex((entry) => entry.id === compaction.id),
  );
  const suffix = entries.slice(start);
  for (const entry of suffix) if (entry.type === 'custom') pinned.delete(entry.customType);
  let parentId: string | null = null;
  const pins = [...pinned.values()];
  return [...pins, ...suffix].map((entry, index) => {
    const next = index <= pins.length ? { ...entry, parentId } : entry;
    parentId = next.id;
    return next;
  });
}

export interface BridgedSessionSync {
  open(): SessionManager;
  append(entry: Entry): void;
  replace(entries: readonly Entry[], preserve?: readonly SessionEntry[]): void;
  compact(): void;
  pending(): readonly SessionEntry[];
  localLeaf(durableLeaf: string | null): string | null;
  toHarnessId(entryId: string): string;
  toPiId(entryId: string | null): string | null;
}

export const bridgedSessionSync = new WeakMap<SessionManager, BridgedSessionSync>();

/**
 * A SessionManager backed by the session the server already has open.
 *
 * Pi extensions read history through a SessionManager, which is JSONL backed, while the server
 * persists to SQLite through the harness. Rather than opening a second connection and taking a
 * second history lease, the manager is hydrated in memory from the live session and its writes
 * are mirrored back through the same harness runtime.
 *
 * `_persist` is public in Pi's source and in its shipped types, but it is not a documented
 * extension point, so the guard below turns a rename in a future Pi release into an immediate,
 * named failure instead of history that silently stops being recorded.
 */
export async function createBridgedSessionManager(
  runtime: PiExtensionRuntime,
  cwd: string,
  onNotice?: (message: string) => void,
  /** The branch the caller has already read, so opening a session scans it once. */
  branchEntries?: readonly Entry[],
  /** Estimated serialized bytes of the Pi history held in memory, reported on every change. */
  onHistorySize?: (bytes: number) => void,
): Promise<SessionManager> {
  const identity = await runtime.readSessionIdentity();
  const storedMetadata = await runtime.readSessionMetadata();
  const metadata = {
    id: runtime.sessionId,
    cwd: (typeof storedMetadata.workspaceRoot === 'string' && storedMetadata.workspaceRoot) || cwd,
    createdAt: identity?.createdAt ?? Date.now(),
    parentSessionId: identity?.parentSessionId || undefined,
  };
  const entries = branchEntries ?? (await readPiWindow(runtime)).entries;
  const header: PiSessionHeaderInput = {
    id: metadata.id,
    cwd: metadata.cwd ?? cwd,
    createdAt: metadata.createdAt,
    ...(metadata.parentSessionId === undefined ? {} : { parentSessionId: metadata.parentSessionId }),
  };

  // ExtensionContext is synchronous. Stage the current window, advancing it with
  // the same durable suffixes as a live manager, but don't build Pi's indexes
  // or bind its persistence machinery until the extension requests history.
  let staged = toPiSessionEntries(entries);
  let live: SessionManager | undefined;
  const open = () => {
    if (live) return live;
    const manager = SessionManager.inMemory(
      header.cwd,
      { id: header.id, ...(header.parentSessionId === undefined ? {} : { parentSession: header.parentSessionId }) },
      [toPiSessionHeader(header), ...staged],
    );
    bindManager(manager, runtime, onNotice, onHistorySize);
    staged = [];
    live = manager;
    return manager;
  };
  const current = () => live && bridgedSessionSync.get(live);
  let stagedBytes = 0;
  const measure = () => {
    if (!onHistorySize) return;
    stagedBytes = staged.reduce((total, entry) => total + JSON.stringify(entry).length, 0);
    onHistorySize(stagedBytes);
  };
  const stage: BridgedSessionSync = {
    append(entry) {
      if (live) return current()!.append(entry);
      if (staged.some((item) => item.id === entry.id)) return;
      const converted = toPiSessionEntry(
        entry,
        entry.type === 'compaction'
          ? (entry.firstKeptEntryId ?? boundaryEntryId(staged, entry.retainedTail.length))
          : undefined,
      );
      if (!converted) return;
      staged.push(converted);
      if (entry.type === 'compaction') stage.compact();
      else if (onHistorySize) {
        stagedBytes += JSON.stringify(converted).length;
        onHistorySize(stagedBytes);
      }
    },
    replace(next, preserve = []) {
      if (live) return current()!.replace(next, preserve);
      staged = toPiSessionEntries(next);
      const ids = new Set(staged.map((entry) => entry.id));
      for (const item of preserve) if (!ids.has(item.id)) staged.push({ ...item, parentId: staged.at(-1)?.id ?? null });
      measure();
    },
    compact() {
      if (live) return current()!.compact();
      staged = windowPiEntries(staged);
      measure();
    },
    pending: () => current()?.pending() ?? [],
    localLeaf: (leaf) => current()?.localLeaf(leaf) ?? null,
    toHarnessId: (id) => current()?.toHarnessId(id) ?? id,
    toPiId: (id) => current()?.toPiId(id) ?? id,
    open,
  };
  // The host needs only these window operations to advance the staged revision.
  // Pi extensions receive the real manager through the context getter below.
  const bridge = new Proxy(Object.create(SessionManager.prototype) as SessionManager, {
    get(_target, key) {
      if (key === 'then') return undefined;
      if (!live) {
        if (key === 'getEntries') return () => [...staged];
        if (key === 'getEntry') return (id: string) => staged.find((entry) => entry.id === id);
        if (key === 'getLeafId') return () => staged.at(-1)?.id ?? null;
        if (key === 'branch')
          return (id: string) => {
            if (id !== staged.at(-1)?.id) open().branch(id);
          };
      }
      const manager = open();
      const value = Reflect.get(manager, key);
      return typeof value === 'function' ? value.bind(manager) : value;
    },
  });
  bridgedSessionSync.set(bridge, stage);
  measure();
  return bridge;
}

function bindManager(
  manager: SessionManager,
  runtime: PiExtensionRuntime,
  onNotice?: (message: string) => void,
  onHistorySize?: (bytes: number) => void,
) {
  if (typeof manager._persist !== 'function') {
    throw new Error("Pi's SessionManager no longer exposes '_persist'; the headless session bridge must be updated");
  }
  const append = (manager as unknown as { _appendEntry?: (entry: SessionEntry) => void })._appendEntry;
  if (typeof append !== 'function') {
    throw new Error("Pi's SessionManager no longer exposes '_appendEntry'; the live session bridge must be updated");
  }

  let syncingHarnessEntry = false;
  const pendingMirrors: Array<{
    readonly entry: SessionEntry;
    readonly mirrored: { customType: string; data: unknown };
  }> = [];
  const harnessToPiId = new Map<string, string>();
  const piToHarnessId = new Map<string, string>();
  // ponytail: JSON length estimates heap use; appends add one entry, window swaps re-measure.
  const entryBytes = (entry: SessionEntry) => JSON.stringify(entry).length;
  let historyBytes = 0;
  const measure = () => {
    if (onHistorySize === undefined) return;
    historyBytes = manager.getEntries().reduce((total, entry) => total + entryBytes(entry), 0);
    onHistorySize(historyBytes);
  };
  const persist = manager._persist.bind(manager);
  manager._persist = (entry) => {
    persist(entry);
    if (onHistorySize !== undefined) {
      historyBytes += entryBytes(entry);
      onHistorySize(historyBytes);
    }
    if (syncingHarnessEntry) return;
    const mirrored = fromPiSessionEntry(entry);
    if (mirrored === undefined) return;
    const pending = { entry, mirrored };
    pendingMirrors.push(pending);
    void runtime.appendCustomEntry(mirrored.customType, mirrored.data).catch((error: unknown) => {
      // Failed writes remain local and must survive a later window replacement. Without a notice sink the
      // failure still reaches the process log, as headless startup reports unhandled provider failures.
      const emitNotice =
        onNotice ??
        ((message: string) =>
          Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(Effect.logWarning(message)));
      emitNotice(
        `Pi session write for '${mirrored.customType}' was not mirrored: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };
  const resolvePiId = (entryId: string | null): string | null => {
    if (entryId === null) return null;
    return harnessToPiId.get(entryId) ?? entryId;
  };
  const sync: BridgedSessionSync = {
    open: () => manager,
    append(entry) {
      if (manager.getEntry(resolvePiId(entry.id) ?? entry.id) !== undefined) return;
      if (entry.type === 'custom') {
        const pendingIndex = pendingMirrors.findIndex(
          (pending) =>
            pending.mirrored.customType === entry.customType && sameMirrorData(pending.mirrored.data, entry.data),
        );
        if (pendingIndex !== -1) {
          const pending = pendingMirrors.splice(pendingIndex, 1)[0];
          if (pending !== undefined) {
            harnessToPiId.set(entry.id, pending.entry.id);
            piToHarnessId.set(pending.entry.id, entry.id);
          }
          return;
        }
      }
      const converted =
        entry.type === 'compaction'
          ? toPiSessionEntry(
              entry,
              entry.firstKeptEntryId === undefined
                ? boundaryEntryId(manager.getBranch(), entry.retainedTail.length)
                : (resolvePiId(entry.firstKeptEntryId) ?? undefined),
            )
          : toPiSessionEntry(entry);
      if (converted === undefined) return;
      const parentId = resolvePiId(converted.parentId);
      syncingHarnessEntry = true;
      try {
        append.call(manager, parentId === converted.parentId ? converted : { ...converted, parentId });
      } finally {
        syncingHarnessEntry = false;
      }
      if (entry.type === 'compaction') sync.compact();
    },
    compact() {
      const compacted = windowPiEntries(manager.getBranch());
      const ids = new Set(compacted.map((item) => item.id));
      let parentId = compacted.at(-1)?.id ?? null;
      for (const { entry: local } of pendingMirrors) {
        if (ids.has(local.id)) continue;
        compacted.push({ ...local, parentId });
        parentId = local.id;
      }
      replacePiEntries(manager, compacted);
      measure();
    },
    replace(entries, preserve = []) {
      // Reconcile durable acknowledgements first, retaining extension-generated IDs.
      for (const entry of entries) sync.append(entry);
      const byId = new Map(toPiSessionEntries(entries).map((entry) => [entry.id, entry]));
      const converted = entries.flatMap((raw) => {
        const entry = byId.get(raw.id) ?? manager.getEntry(resolvePiId(raw.id) ?? raw.id);
        if (entry === undefined) return [];
        const existing = manager.getEntry(resolvePiId(raw.id) ?? raw.id);
        const id = resolvePiId(raw.id) ?? raw.id;
        const parentId = resolvePiId(raw.parentId);
        return [
          {
            ...(existing ?? entry),
            id,
            parentId,
            ...(entry.type === 'compaction' ? { firstKeptEntryId: resolvePiId(entry.firstKeptEntryId)! } : {}),
          } as SessionEntry,
        ];
      });
      const ids = new Set(converted.map((entry) => entry.id));
      const locals = [...preserve, ...pendingMirrors.map((pending) => pending.entry)].filter((entry) => {
        if (ids.has(entry.id)) return false;
        ids.add(entry.id);
        return true;
      });
      let parentId = converted.at(-1)?.id ?? null;
      for (const entry of locals) {
        converted.push({ ...entry, parentId });
        parentId = entry.id;
      }
      replacePiEntries(manager, converted);
      measure();
      // ponytail: aliases retain only IDs, never payloads, until the session is disposed.
    },
    pending: () => pendingMirrors.map((pending) => pending.entry),
    localLeaf(durableLeaf) {
      const locals = new Set(pendingMirrors.map((pending) => pending.entry.id));
      let parentId = durableLeaf;
      // A replacement already places locals at the tip. Find its durable anchor first.
      while (parentId !== null && locals.has(parentId)) parentId = manager.getEntry(parentId)?.parentId ?? null;
      const parents = new Map<string, string | null>();
      for (const { entry } of pendingMirrors) {
        parents.set(entry.id, parentId);
        parentId = entry.id;
      }
      if (manager.getEntries().some((entry) => parents.has(entry.id) && entry.parentId !== parents.get(entry.id)))
        replacePiEntries(
          manager,
          manager
            .getEntries()
            .map((entry) => (parents.has(entry.id) ? { ...entry, parentId: parents.get(entry.id)! } : entry)),
        );
      return pendingMirrors.at(-1)?.entry.id ?? null;
    },
    toHarnessId: (entryId) => piToHarnessId.get(entryId) ?? entryId,
    toPiId: resolvePiId,
  };
  bridgedSessionSync.set(manager, sync);
  measure();
}
