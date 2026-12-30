import { createContext } from 'react';

import type { StatusTone } from './StatusBadge';

/** State shared by shell-rendered timeline frames and downloaded tool content. */
export interface MessageItemState {
  tone: StatusTone;
  expandable: boolean;
  expanded: boolean;
  toggle: () => void;
}

export const MessageItemContext = createContext<MessageItemState>({
  tone: 'neutral',
  expandable: false,
  expanded: false,
  toggle: () => undefined,
});

export const MessageItemGroupContext = createContext<{ tone: StatusTone } | null>(null);

export interface OpenSheet {
  keep: () => boolean;
  close: () => void;
  setNote: (note: string | undefined) => void;
}

/** One shell-owned list across every downloaded UI module, oldest sheet first. */
const openSheets: OpenSheet[] = [];
const presentedSheets = new Set<OpenSheet>();
const sheetListeners = new Set<() => void>();
let yielded = false;

/** Closing sheets still occlude their canvas until native dismissal or unmount. */
export function hasPresentedSheets(): boolean {
  return presentedSheets.size > 0;
}

export function subscribePresentedSheets(listener: () => void): () => void {
  sheetListeners.add(listener);
  return () => {
    sheetListeners.delete(listener);
  };
}

export function registerSheet(sheet: OpenSheet): void {
  if (!openSheets.includes(sheet)) openSheets.push(sheet);
  if (presentedSheets.has(sheet)) return;
  presentedSheets.add(sheet);
  for (const listener of sheetListeners) listener();
}

export function dismissSheet(sheet: OpenSheet): void {
  if (presentedSheets.delete(sheet)) for (const listener of sheetListeners) listener();
}

export function unregisterSheet(sheet: OpenSheet): void {
  const index = openSheets.indexOf(sheet);
  if (index >= 0) openSheets.splice(index, 1);
}

/** A prompt holds the screen, so sheets must not open over it without a person's action. */
export function sheetsYielded(): boolean {
  return yielded;
}

/** Close top-down until unsaved work keeps a sheet open; undefined only clears the note. */
export function yieldSheets(note: string | undefined): void {
  yielded = note !== undefined;
  if (note === undefined) {
    for (const sheet of openSheets) sheet.setNote(undefined);
    return;
  }
  for (let index = openSheets.length - 1; index >= 0; index -= 1) {
    if (openSheets[index].keep()) {
      for (const sheet of openSheets.slice(0, index + 1)) sheet.setNote(note);
      return;
    }
    openSheets[index].close();
  }
}
