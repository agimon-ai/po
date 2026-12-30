import { defineHostStore } from '@agimon-ai/po-core/native';

import type { CanvasBoardDocument } from '../../../../../types/canvasBoard';
import type { CanvasNativeLoaded } from './canvasBoardApi.native';
import type { CanvasNativeChange } from './canvasChangedStore.native';
import type { CanvasViewport } from './canvasSpatial';

export type CanvasBoardMode = 'map' | 'sequences' | 'threads';

/** Native slot session ids are already host-qualified. Keep paths and session ids as separate key parts. */
export const canvasBoardLocalKey = (qualifiedSessionId: string | null, canonicalBoardPath: string) =>
  JSON.stringify([qualifiedSessionId, canonicalBoardPath]);

export interface CanvasBoardLocalEntry {
  draftDocument?: CanvasBoardDocument;
  baseSha256?: string;
  ownShas: ReadonlySet<string>;
  writable: boolean;
  dirty: boolean;
  conflict: boolean;
  generation: number;
  revisionLineage: number;
  inFlightSave?: Promise<boolean>;
  saveEchoes: readonly string[];
  lastChange?: CanvasNativeChange | null;
  pendingReloadId?: symbol;
  copyError?: boolean;
  reloadError?: 'offline' | 'invalid';
  savedCopyPath?: string;
  copyBusy?: boolean;
  reloadBusy?: boolean;
  viewport?: CanvasViewport;
  mode: CanvasBoardMode;
  stopped?: boolean;
  saveError?: string;
  retries: number;
}

const DEFAULT_ENTRY: CanvasBoardLocalEntry = {
  ownShas: new Set(),
  writable: false,
  dirty: false,
  conflict: false,
  generation: 0,
  revisionLineage: 0,
  saveEchoes: [],
  mode: 'map',
  retries: 0,
};

type Records = Readonly<Record<string, CanvasBoardLocalEntry>>;
export const canvasBoardLocal = defineHostStore<Records>({});
export const selectCanvasBoardLocal = (records: Records, key: string) => records[key] ?? DEFAULT_ENTRY;
export const getCanvasBoardLocal = (key: string) => selectCanvasBoardLocal(canvasBoardLocal.store.state, key);
export const resetCanvasBoardLocal = () => canvasBoardLocal.reset();

export function updateCanvasBoardLocal(key: string, update: (current: CanvasBoardLocalEntry) => CanvasBoardLocalEntry) {
  canvasBoardLocal.update((records) => {
    const current = selectCanvasBoardLocal(records, key);
    const next = update(current);
    return next === current ? records : { ...records, [key]: next };
  });
}

export function editCanvasBoardLocal(
  entry: CanvasBoardLocalEntry,
  draftDocument: CanvasBoardDocument,
): CanvasBoardLocalEntry {
  return {
    ...entry,
    draftDocument,
    generation: entry.generation + 1,
    dirty: true,
    retries: 0,
    pendingReloadId: undefined,
    reloadBusy: false,
    reloadError: undefined,
    savedCopyPath: undefined,
  };
}

export function replaceCanvasBoardLocal(
  entry: CanvasBoardLocalEntry,
  board: Omit<CanvasNativeLoaded, 'sha256'> & { sha256?: string },
): CanvasBoardLocalEntry {
  return {
    ...DEFAULT_ENTRY,
    mode: entry.mode,
    viewport: entry.viewport,
    lastChange: entry.lastChange,
    // Keep the physical write slot occupied until the old request has actually settled.
    inFlightSave: entry.inFlightSave,
    draftDocument: board.document,
    baseSha256: board.sha256,
    writable: board.writable,
    generation: entry.generation + 1,
    revisionLineage: entry.revisionLineage + 1,
  };
}

export function finishCanvasBoardSave(
  entry: CanvasBoardLocalEntry,
  generation: number,
  sha256: string,
): CanvasBoardLocalEntry {
  const ownShas = new Set([...entry.ownShas, sha256]);
  const conflict = entry.conflict || entry.saveEchoes.some((sha) => !ownShas.has(sha));
  return {
    ...entry,
    ownShas,
    baseSha256: sha256,
    dirty: entry.generation !== generation,
    conflict,
    retries: 0,
    saveError: undefined,
  };
}
