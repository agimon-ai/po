import { Store } from '@tanstack/store';

import { traceStore } from '../lib/uiTrace';

/** Where the page remembers its chrome layout; one key per machine. */
const DOCK_STORAGE_KEY = 'po.web.dock';
/** The dock tab each session last showed. The pre-v2 global key is ignored. */
const DOCK_TABS_STORAGE_KEY = 'po.web.dock-tab.v2';
/** Sessions remembered; the oldest choice is forgotten first. */
const DOCK_TABS_LIMIT = 50;
/** Choices made before any session is focused. */
const NO_SESSION = '';

/**
 * Which face of the dock is showing. The host owns `activity` and `context`;
 * installed plugins may contribute additional opaque ids.
 */
export type DockTab = string;
export interface UiState {
  /** Whether the activity dock is shown; survives route changes and reloads. */
  dockOpen: boolean;
  /**
   * Whether the person has ever chosen the dock's state on this machine. A template that
   * starts calm can show the dock only once it is chosen, without changing `dockOpen`.
   */
  dockChosen: boolean;
  /**
   * The tab the person picked, per session, in pick order (oldest first).
   * A temporarily unavailable face shows Activity without overwriting the choice.
   * Disabling a selected face's required mode clears that choice instead.
   */
  dockTabs: Readonly<Record<string, DockTab>>;
}

function readDock(): Pick<UiState, 'dockOpen' | 'dockChosen'> {
  try {
    const stored = window.localStorage.getItem(DOCK_STORAGE_KEY);
    return { dockOpen: stored !== 'closed', dockChosen: stored !== null };
  } catch {
    return { dockOpen: true, dockChosen: false };
  }
}

function readDockTabs(): Record<string, DockTab> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(DOCK_TABS_STORAGE_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '',
      ),
    );
  } catch {
    return {};
  }
}

export const uiStore = traceStore('ui', new Store<UiState>({ ...readDock(), dockTabs: readDockTabs() }));

/** The tab a session last showed, or Activity for a session never seen here. */
export function dockTabFor(state: UiState, sessionId: string | null): DockTab {
  return state.dockTabs[sessionId ?? NO_SESSION] ?? 'activity';
}

export function setDockOpen(open: boolean): void {
  uiStore.setState((state) =>
    state.dockOpen === open && state.dockChosen ? state : { ...state, dockOpen: open, dockChosen: true },
  );
  try {
    window.localStorage.setItem(DOCK_STORAGE_KEY, open ? 'open' : 'closed');
  } catch {
    // Persistence is optional: the in-memory preference above remains applied.
    return;
  }
}

/** Records the person's pick, or clears a selected face when its required mode is disabled. */
export function setDockTab(sessionId: string | null, tab: DockTab): void {
  const key = sessionId ?? NO_SESSION;
  if (uiStore.state.dockTabs[key] === tab) return;
  // Re-inserting moves the session to the newest end, so the cap drops the stalest pick.
  const others = Object.entries(uiStore.state.dockTabs).filter(([session]) => session !== key);
  const entries = [...others, [key, tab] as const].slice(-DOCK_TABS_LIMIT);
  const dockTabs = Object.fromEntries(entries);
  uiStore.setState((state) => ({ ...state, dockTabs }));
  try {
    window.localStorage.setItem(DOCK_TABS_STORAGE_KEY, JSON.stringify(dockTabs));
  } catch {
    // Persistence is optional: the in-memory selection above remains applied.
    return;
  }
}
