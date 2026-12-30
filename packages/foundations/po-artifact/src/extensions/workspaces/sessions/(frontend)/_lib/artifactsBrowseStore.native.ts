import { defineHostStore } from '@agimon-ai/po-core/native';

/**
 * Per-session browse state for the native Artifacts sheet: selected source, search,
 * Recent expansion, expanded folders, active open path, and per-source scroll anchors.
 *
 * ponytail: in-memory via @tanstack/store (survives sheet close/reopen, Back navigation,
 * and session switches cleanly within NATIVE_HOST_MODULES). Cold-start SQLite persistence
 * is deferred unless separately approved.
 */
export interface NativeArtifactBrowseState {
  readonly sourceId: string | null;
  readonly searchQuery: string;
  readonly recentExpanded: boolean;
  readonly expandedFolders: readonly string[];
  readonly openPath?: string;
  readonly scrollAnchorBySource: Readonly<Record<string, string | undefined>>;
}

export const DEFAULT_NATIVE_ARTIFACT_BROWSE: NativeArtifactBrowseState = {
  sourceId: null,
  searchQuery: '',
  recentExpanded: false,
  expandedFolders: [],
  scrollAnchorBySource: {},
};

const MAX_BROWSE_SESSIONS = 32;

export const nativeArtifactBrowse = defineHostStore<Readonly<Record<string, NativeArtifactBrowseState>>>({});

export function selectNativeArtifactBrowse(
  records: Readonly<Record<string, NativeArtifactBrowseState>>,
  sessionId: string | null,
): NativeArtifactBrowseState {
  if (sessionId === null) return DEFAULT_NATIVE_ARTIFACT_BROWSE;
  return records[sessionId] ?? DEFAULT_NATIVE_ARTIFACT_BROWSE;
}

export function updateNativeArtifactBrowse(
  sessionId: string,
  update: (current: NativeArtifactBrowseState) => NativeArtifactBrowseState,
): void {
  nativeArtifactBrowse.update((records) => {
    const current = records[sessionId] ?? DEFAULT_NATIVE_ARTIFACT_BROWSE;
    const next = update(current);
    if (next === current && records[sessionId] !== undefined) return records;
    const entries = Object.entries(records).filter(([key]) => key !== sessionId);
    entries.push([sessionId, next]);
    return Object.fromEntries(entries.slice(-MAX_BROWSE_SESSIONS));
  });
}

export function setNativeArtifactScrollAnchor(sessionId: string, sourceKey: string, rowKey: string | undefined): void {
  updateNativeArtifactBrowse(sessionId, (current) => {
    if (current.scrollAnchorBySource[sourceKey] === rowKey) return current;
    return {
      ...current,
      scrollAnchorBySource: { ...current.scrollAnchorBySource, [sourceKey]: rowKey },
    };
  });
}
