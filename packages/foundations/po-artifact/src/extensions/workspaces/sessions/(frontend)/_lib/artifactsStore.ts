import { defineHostStore, defineSessionStore } from '@agimon-ai/po-core/web';
import {
  DEFAULT_FILE_BROWSER_FILTERS,
  isFileLayout,
  type FileBrowserFilters,
  type FileLayout,
  type FileSort,
  type FileSortDirection,
} from '@agimon-ai/po-web-components';

import { artifactsChannelType, type ArtifactItem } from '../../../../../types/artifacts';
import {
  artifactStatus,
  parseArtifactSnapshot,
  type ArtifactMoveNotice,
  type ArtifactSeenRecord,
  type ArtifactView,
} from './artifactView';

export const artifacts = defineSessionStore<ArtifactView & { loaded: boolean }>({ items: [], loaded: false });

export const artifactsChannel = artifacts.channel<ArtifactView>({
  channel: artifactsChannelType,
  parse: parseArtifactSnapshot,
  reduce: (_current, snapshot) => ({ ...snapshot, loaded: true }),
});

export const artifactMoveNotice = defineSessionStore<ArtifactMoveNotice | null>(null);
const LAYOUT_KEY = 'po.artifacts.layout.v1';

export function readArtifactLayout(): FileLayout {
  try {
    const value = globalThis.localStorage.getItem(LAYOUT_KEY);
    return isFileLayout(value) ? value : 'tree';
  } catch {
    return 'tree';
  }
}

export const artifactLayout = defineHostStore<FileLayout>(readArtifactLayout());

export function setArtifactLayout(layout: FileLayout): void {
  artifactLayout.update(() => layout);
  try {
    globalThis.localStorage.setItem(LAYOUT_KEY, layout);
  } catch {
    // A blocked or full store only loses the preference after this page closes.
  }
}

/** Sessions remembered per browser record; the stalest session is forgotten first. */
const SESSION_LIMIT = 50;
const SEEN_KEY = 'po.artifacts.seen.v1';
const BROWSE_KEY = 'po.artifacts.browse.v1';
/** Files remembered per session; the earliest opened is forgotten first and then reads by the baseline. */
const SEEN_PATH_LIMIT = 1000;
const EXPANDED_LIMIT = 200;

type SessionRecords<T> = Readonly<Record<string, T>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readSessions<T>(key: string, parse: (value: unknown) => T | undefined): SessionRecords<T> {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage.getItem(key) ?? '{}');
    if (!isRecord(stored)) return {};
    return Object.fromEntries(
      Object.entries(stored).flatMap(([sessionId, value]) => {
        const parsed = parse(value);
        return parsed === undefined ? [] : [[sessionId, parsed] as const];
      }),
    );
  } catch {
    return {};
  }
}

/** Moves the session to the newest end so the cap drops the stalest one. */
function withSession<T>(records: SessionRecords<T>, sessionId: string, value: T): SessionRecords<T> {
  return Object.fromEntries(
    [...Object.entries(records).filter(([id]) => id !== sessionId), [sessionId, value] as const].slice(-SESSION_LIMIT),
  );
}

function save(key: string, records: SessionRecords<unknown>): void {
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(records));
  } catch {
    // A blocked or full store keeps the record for this page only.
  }
}

function parseSeen(value: unknown): ArtifactSeenRecord | undefined {
  if (!isRecord(value) || typeof value.baseline !== 'number' || !isRecord(value.seen)) return undefined;
  const seen = Object.fromEntries(
    Object.entries(value.seen).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
  );
  return { baseline: value.baseline, seen };
}

/**
 * What the person has seen, per session, in this browser.
 *
 * ponytail: "viewed" means opened from the Artifacts face or from an artifact
 * link that opens Po's own preview. An Author tab opened from a transcript link
 * and returning to an already open tab are not recorded. Add a host "tab
 * opened" hook if people notice.
 */
export const artifactSeen = defineHostStore<SessionRecords<ArtifactSeenRecord>>(readSessions(SEEN_KEY, parseSeen));

/** The baseline for a session seen for the first time: files already listed count as seen. */
function firstRecord(sessionId: string): ArtifactSeenRecord | undefined {
  const snapshot = artifacts.select(artifacts.store.state, sessionId);
  if (!snapshot.loaded || snapshot.errorState !== undefined) return undefined;
  return { baseline: Math.max(0, ...snapshot.items.map((item) => item.modifiedAt)), seen: {} };
}

function updateSeen(sessionId: string, update: (record: ArtifactSeenRecord) => ArtifactSeenRecord): void {
  const current = artifactSeen.store.state[sessionId] ?? firstRecord(sessionId);
  // Nothing to compare against until the session's list arrives; the seed records the baseline then.
  if (current === undefined) return;
  const next = update(current);
  if (next === current) return;
  artifactSeen.update((records) => withSession(records, sessionId, next));
  save(SEEN_KEY, artifactSeen.store.state);
}

export function markArtifactViewed(sessionId: string, item: Pick<ArtifactItem, 'path' | 'modifiedAt'>): void {
  updateSeen(sessionId, (record) => {
    if (record.seen[item.path] === item.modifiedAt) return record;
    const others = Object.entries(record.seen).filter(([path]) => path !== item.path);
    const entries = [...others, [item.path, item.modifiedAt] as const].slice(-SEEN_PATH_LIMIT);
    return { ...record, seen: Object.fromEntries(entries) };
  });
}

/** Everything listed now counts as seen; anything newer than the newest file reads as New again. */
export function markAllArtifactsViewed(sessionId: string, items: readonly ArtifactItem[]): void {
  updateSeen(sessionId, () => ({
    baseline: Math.max(0, ...items.map((item) => item.modifiedAt)),
    seen: {},
  }));
}

/** Files the person has not opened yet or that changed since: New plus Edited. */
export function unviewedArtifactCount(sessionId: string | null): number {
  if (sessionId === null) return 0;
  const record = artifactSeen.store.state[sessionId];
  return artifacts
    .select(artifacts.store.state, sessionId)
    .items.filter((item) => artifactStatus(item, record) !== 'viewed').length;
}

/**
 * The first list this browser receives for a session sets its baseline: files
 * already there count as seen, so an old session opens calm instead of every
 * file reading New. Runs from the store, not the face, so a batch Po makes
 * before the person opens the Artifacts face still reads New.
 */
function seedBaselines(): void {
  for (const sessionId of Object.keys(artifacts.store.state)) {
    if (artifactSeen.store.state[sessionId] !== undefined) continue;
    const record = firstRecord(sessionId);
    if (record !== undefined) updateSeen(sessionId, () => record);
  }
}
artifacts.store.subscribe(seedBaselines);

/** Where the person left the Artifacts face, per session. The search text is not saved across reloads. */
export interface ArtifactBrowseState {
  filters: FileBrowserFilters;
  sort: FileSort;
  direction: FileSortDirection;
  expanded: readonly string[];
  /** The file last opened from the face, kept highlighted. */
  openPath?: string;
  /** The open section's key; `null` for Recent, absent until they pick one from the menu. */
  source?: string | null;
  query: string;
  searchOpen: boolean;
}

export const DEFAULT_ARTIFACT_BROWSE: ArtifactBrowseState = {
  filters: { ...DEFAULT_FILE_BROWSER_FILTERS, location: 'artifacts' },
  sort: 'modified',
  direction: 'desc',
  expanded: [],
  query: '',
  searchOpen: false,
};

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return options.includes(value as T) ? (value as T) : fallback;
}

function parseBrowse(value: unknown): ArtifactBrowseState | undefined {
  if (!isRecord(value)) return undefined;
  const filters = isRecord(value.filters) ? value.filters : {};
  return {
    filters: {
      status: oneOf(filters.status, ['all', 'new', 'edited', 'viewed'], 'all'),
      type: oneOf(filters.type, ['any', 'Markdown', 'Image', 'Code', 'Web page', 'Data', 'Document', 'Other'], 'any'),
      modified: oneOf(filters.modified, ['any', 'today', '7days', '30days'], 'any'),
      // An older `host` location moved to po-space, so it reads as Artifacts.
      location: oneOf(filters.location, ['artifacts', 'temporary'], 'artifacts'),
    },
    sort: oneOf(value.sort, ['name', 'size', 'modified'], 'modified'),
    direction: oneOf(value.direction, ['asc', 'desc'], 'desc'),
    expanded: Array.isArray(value.expanded)
      ? value.expanded.filter((path): path is string => typeof path === 'string').slice(0, EXPANDED_LIMIT)
      : [],
    ...(typeof value.openPath === 'string' ? { openPath: value.openPath } : {}),
    ...(typeof value.source === 'string' || value.source === null ? { source: value.source } : {}),
    query: '',
    searchOpen: false,
  };
}

export const artifactBrowse = defineHostStore<SessionRecords<ArtifactBrowseState>>(
  readSessions(BROWSE_KEY, parseBrowse),
);

export function updateArtifactBrowse(
  sessionId: string,
  update: (state: ArtifactBrowseState) => ArtifactBrowseState,
): void {
  const next = update(artifactBrowse.store.state[sessionId] ?? DEFAULT_ARTIFACT_BROWSE);
  artifactBrowse.update((records) => withSession(records, sessionId, next));
  // The query lives for the page only: a search that hides files after a reload reads as missing files.
  save(
    BROWSE_KEY,
    Object.fromEntries(
      Object.entries(artifactBrowse.store.state).map(([id, state]) => [
        id,
        { ...state, query: '', searchOpen: false, expanded: state.expanded.slice(0, EXPANDED_LIMIT) },
      ]),
    ),
  );
}
