/**
 * The desktop's window layout as plain data, with the pure moves the person can make on it.
 * The component owns state and storage; everything here is a function of its inputs.
 *
 * Windows float. A session window opens at a default slot from a grid that fills the free
 * space, and keeps it until the person moves or resizes it. A temporary tab opened in its own
 * window stacks on its session window: the stack shares the session window's place. A workflow
 * step's window, and its tabs, stack on the workflow's window while that is open.
 */

/** Percent of the desktop: left, top, width, height. Percentages keep a layout across resizes. */
export type Rect = readonly [number, number, number, number];

export type WindowKind = 'session' | 'tab' | 'settings' | 'page';

export interface DesktopWindow {
  id: string;
  kind: WindowKind;
  sessionId?: string;
  tabId?: string;
  /** Set once moved or resized; until then the window sits at its default place. */
  rect?: Rect;
  minimized?: boolean;
  maximized?: boolean;
  /** The workflow window a step's window stacks on. Recomputed from live data on every draw, never saved. */
  stackOn?: string;
}

export interface DesktopLayout {
  version: 1;
  /** Open order, which keeps default slots and bar buttons from shuffling on focus. */
  windows: readonly DesktopWindow[];
  /** Window ids back to front. */
  z: readonly string[];
  /** The person's Activity widgets in order; null shows every group the plugins declare. */
  widgets: readonly string[] | null;
  /** Widgets explicitly folded by the person. New widgets start open. */
  collapsed: readonly string[];
  activityHidden: boolean;
}

export interface Stack {
  root: string;
  /** Back to front; the last one is what the person sees. */
  members: readonly DesktopWindow[];
}

export type SnapZone = 'left' | 'right' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'max';

export const LAYOUT_STORAGE_KEY = 'po.web.desktop.v1';
export const EMPTY_LAYOUT: DesktopLayout = {
  version: 1,
  windows: [],
  z: [],
  widgets: null,
  collapsed: [],
  activityHidden: false,
};

const FULL: Rect = [0, 0, 100, 100];
/** Where windows that take no slot open. */
const FLOAT: Record<Exclude<WindowKind, 'session' | 'tab'>, Rect> = {
  settings: [18, 8, 64, 80],
  page: [14, 6, 72, 86],
};
/** A saved layout past this many windows is rubbish, not a desktop. */
const MAX_WINDOWS = 40;
const EDGE = 12;
const CORNER = 48;
/** At least this much of a window stays on the desktop, so its title can always be grabbed. */
const KEEP = 10;
/** Three windows open side by side from this desktop width. */
const WIDE = 1600;

export const sessionWindowId = (sessionId: string): string => `session:${sessionId}`;
export const tabWindowId = (sessionId: string, tabId: string): string => `tab:${sessionId}:${tabId}`;

/** A step's window joins its workflow's stack, a tab window its session's; every other window is its own. */
export function stackRoot(win: DesktopWindow): string {
  return win.stackOn ?? (win.kind === 'tab' && win.sessionId !== undefined ? sessionWindowId(win.sessionId) : win.id);
}

/**
 * Puts each workflow step's window and its tab windows on the workflow's window while that is open, so they
 * move, minimise and close together. `stepParent` names a step session's workflow session from live data; a
 * window whose workflow window is gone stands alone again. Unchanged input returns the same layout.
 */
export function restackSteps(
  layout: DesktopLayout,
  stepParent: (sessionId: string) => string | undefined,
): DesktopLayout {
  let changed = false;
  const windows = layout.windows.map((win) => {
    const parent =
      (win.kind === 'session' || win.kind === 'tab') && win.sessionId !== undefined
        ? stepParent(win.sessionId)
        : undefined;
    const target =
      parent !== undefined && findWindow(layout, sessionWindowId(parent)) !== undefined
        ? sessionWindowId(parent)
        : undefined;
    if (win.stackOn === target) return win;
    changed = true;
    const { stackOn: _stale, ...rest } = win;
    return target === undefined ? rest : { ...rest, stackOn: target };
  });
  return changed ? { ...layout, windows } : layout;
}

export function findWindow(layout: DesktopLayout, id: string): DesktopWindow | undefined {
  return layout.windows.find((win) => win.id === id);
}

/** Stacks in open order, members back to front. */
export function stacksOf(layout: DesktopLayout): Stack[] {
  const roots: string[] = [];
  for (const win of layout.windows) {
    const root = stackRoot(win);
    if (!roots.includes(root)) roots.push(root);
  }
  return roots.map((root) => ({
    root,
    members: layout.windows
      .filter((win) => stackRoot(win) === root)
      .sort((a, b) => layout.z.indexOf(a.id) - layout.z.indexOf(b.id)),
  }));
}

/** The topmost window that is not minimised, which is the one the person is using. */
export function frontWindow(layout: DesktopLayout): DesktopWindow | undefined {
  for (let index = layout.z.length - 1; index >= 0; index--) {
    const win = findWindow(layout, layout.z[index] as string);
    if (win !== undefined && win.minimized !== true) return win;
  }
  return undefined;
}

/**
 * Default places for `count` session stacks. One fills the desktop, two split it, three put
 * the first in a tall slot (side by side on a wide desktop), four take quarters.
 */
export function slots(count: number, widthPx: number): readonly Rect[] {
  if (count <= 1) return [FULL];
  if (count === 2)
    return [
      [0, 0, 50, 100],
      [50, 0, 50, 100],
    ];
  if (count === 3 && widthPx >= WIDE)
    return [
      [0, 0, 100 / 3, 100],
      [100 / 3, 0, 100 / 3, 100],
      [200 / 3, 0, 100 / 3, 100],
    ];
  if (count === 3)
    return [
      [0, 0, 50, 100],
      [50, 0, 50, 50],
      [50, 50, 50, 50],
    ];
  const quarters: Rect[] = [
    [0, 0, 50, 50],
    [50, 0, 50, 50],
    [0, 50, 50, 50],
    [50, 50, 50, 50],
  ];
  // ponytail: past four, new windows cascade from the last quarter instead of shrinking every
  // window. A proper grid for many windows can replace this when someone runs that many.
  for (let index = 4; index < count; index++) {
    const step = Math.min((index - 3) * 3, 30);
    quarters.push([50 - step, 50 - step, 50, 50]);
  }
  return quarters;
}

/** Where a window is drawn, in percent of the desktop. A stacked tab shares its session's place. */
export function rectOf(layout: DesktopLayout, id: string, widthPx: number): Rect {
  const win = findWindow(layout, id);
  if (win === undefined) return FULL;
  const root = findWindow(layout, stackRoot(win)) ?? win;
  if (root.maximized === true) return FULL;
  if (root.rect !== undefined) return root.rect;
  if (root.kind !== 'session' && root.kind !== 'tab') return FLOAT[root.kind];
  // Stacks take slots, so a step's window sharing its workflow's place takes none of its own.
  const sessions = layout.windows.filter((entry) => entry.kind === 'session' && entry.stackOn === undefined);
  const index = sessions.findIndex((entry) => entry.id === root.id);
  return slots(sessions.length, widthPx)[index] ?? FULL;
}

/**
 * Windows wholly behind one shown window above them, so nothing of them is visible. A narrow desktop draws
 * every window full size, so everything under the front shown window is covered.
 * ponytail: one window must cover it alone; a window hidden only by several together still renders.
 */
export function coveredWindows(layout: DesktopLayout, widthPx: number, narrow: boolean): Set<string> {
  const shown = layout.z.filter((id) => findWindow(layout, id)?.minimized !== true);
  const rects = new Map(shown.map((id) => [id, narrow ? FULL : rectOf(layout, id, widthPx)]));
  const contains = (outer: Rect, inner: Rect): boolean =>
    outer[0] <= inner[0] &&
    outer[1] <= inner[1] &&
    outer[0] + outer[2] >= inner[0] + inner[2] &&
    outer[1] + outer[3] >= inner[1] + inner[3];
  return new Set(
    shown.filter((id, index) => {
      const rect = rects.get(id) ?? FULL;
      return shown.slice(index + 1).some((above) => contains(rects.get(above) ?? FULL, rect));
    }),
  );
}

/** Brings a window's whole stack to the front, keeping the stack's own order, and restores it. */
export function focusWindow(layout: DesktopLayout, id: string): DesktopLayout {
  const win = findWindow(layout, id);
  if (win === undefined) return layout;
  const root = stackRoot(win);
  const members = layout.z.filter((entry) => {
    const member = findWindow(layout, entry);
    return member !== undefined && stackRoot(member) === root;
  });
  const order = [...layout.z.filter((entry) => !members.includes(entry)), ...members];
  const restored = layout.windows.some((entry) => stackRoot(entry) === root && entry.minimized === true);
  if (!restored && order.every((entry, index) => entry === layout.z[index])) return layout;
  return {
    ...layout,
    z: order,
    windows: restored
      ? layout.windows.map((entry) => (stackRoot(entry) === root ? { ...entry, minimized: false } : entry))
      : layout.windows,
  };
}

/**
 * Brings a session's windows above the other sessions' windows in its stack, then the stack to the front:
 * the route naming a workflow, or one of its steps, shows that session rather than whichever sat on top.
 * The session's own tab windows keep their order.
 */
export function raiseSession(layout: DesktopLayout, id: string): DesktopLayout {
  const win = findWindow(layout, id);
  if (win === undefined) return layout;
  const root = stackRoot(win);
  const members = layout.z.filter((entry) => {
    const member = findWindow(layout, entry);
    return member !== undefined && stackRoot(member) === root;
  });
  const own = members.filter((entry) => findWindow(layout, entry)?.sessionId === win.sessionId);
  const order = [
    ...layout.z.filter((entry) => !members.includes(entry)),
    ...members.filter((e) => !own.includes(e)),
    ...own,
  ];
  const moved = order.some((entry, index) => entry !== layout.z[index]);
  return focusWindow(moved ? { ...layout, z: order } : layout, id);
}

/** Opens a window, or brings it forward when it is already open. A new tab window goes on top of its stack. */
export function openWindow(layout: DesktopLayout, win: DesktopWindow): DesktopLayout {
  if (findWindow(layout, win.id) !== undefined) return focusWindow(layout, win.id);
  if (layout.windows.length >= MAX_WINDOWS) return layout;
  return focusWindow({ ...layout, windows: [...layout.windows, win], z: [...layout.z, win.id] }, win.id);
}

/**
 * Closing a session window also closes the windows stacked on it and its own tab windows, so closing a
 * workflow's window closes its steps' windows too. Windows only: no session or run stops.
 */
export function closeWindow(layout: DesktopLayout, id: string): DesktopLayout {
  const win = findWindow(layout, id);
  if (win === undefined) return layout;
  const gone = new Set(
    layout.windows
      .filter(
        (entry) =>
          entry.id === id ||
          (win.kind === 'session' &&
            (stackRoot(entry) === id || (entry.kind === 'tab' && entry.sessionId === win.sessionId))),
      )
      .map((entry) => entry.id),
  );
  return {
    ...layout,
    windows: layout.windows.filter((entry) => !gone.has(entry.id)),
    z: layout.z.filter((entry) => !gone.has(entry)),
  };
}

/** The bar button of a stack already in front: the top window goes to the back of its stack. */
export function swapStack(layout: DesktopLayout, root: string): DesktopLayout {
  const stack = stacksOf(layout).find((entry) => entry.root === root);
  if (stack === undefined || stack.members.length < 2) return focusWindow(layout, root);
  const top = stack.members[stack.members.length - 1] as DesktopWindow;
  const others = stack.members.slice(0, -1).map((entry) => entry.id);
  const order = [...layout.z.filter((entry) => entry !== top.id && !others.includes(entry)), top.id, ...others];
  return focusWindow({ ...layout, z: order }, root);
}

function updateRoot(layout: DesktopLayout, id: string, change: (root: DesktopWindow) => DesktopWindow): DesktopLayout {
  const win = findWindow(layout, id);
  if (win === undefined) return layout;
  const rootId = stackRoot(win);
  return { ...layout, windows: layout.windows.map((entry) => (entry.id === rootId ? change(entry) : entry)) };
}

/** Moving or resizing any window of a stack moves the stack: the place lives on its root. */
export function placeWindow(layout: DesktopLayout, id: string, rect: Rect): DesktopLayout {
  return updateRoot(layout, id, (root) => ({ ...root, rect: clampRect(rect), maximized: false }));
}

export function toggleMaximize(layout: DesktopLayout, id: string): DesktopLayout {
  return updateRoot(layout, id, (root) => ({ ...root, maximized: root.maximized !== true }));
}

/** Back to the default slot or float place. */
export function resetPlace(layout: DesktopLayout, id: string): DesktopLayout {
  return updateRoot(layout, id, ({ rect: _rect, ...root }) => ({ ...root, maximized: false }));
}

export function minimizeWindow(layout: DesktopLayout, id: string): DesktopLayout {
  const win = findWindow(layout, id);
  if (win === undefined) return layout;
  const root = stackRoot(win);
  return {
    ...layout,
    windows: layout.windows.map((entry) => (stackRoot(entry) === root ? { ...entry, minimized: true } : entry)),
  };
}

/** Home: every window on show steps aside, and `hidden` names them so the same button brings them back. */
export function minimizeAll(layout: DesktopLayout): { layout: DesktopLayout; hidden: string[] } {
  const hidden = layout.windows.filter((entry) => entry.minimized !== true).map((entry) => entry.id);
  if (hidden.length === 0) return { layout, hidden };
  return { layout: { ...layout, windows: layout.windows.map((entry) => ({ ...entry, minimized: true })) }, hidden };
}

/** Brings back the windows Home set aside; windows closed meanwhile are simply gone. */
export function restoreWindows(layout: DesktopLayout, ids: readonly string[]): DesktopLayout {
  return {
    ...layout,
    windows: layout.windows.map((entry) => (ids.includes(entry.id) ? { ...entry, minimized: false } : entry)),
  };
}

/** Keeps enough of a window on the desktop to grab its title, at a sane size. */
export function clampRect([left, top, width, height]: Rect): Rect {
  const w = Math.min(Math.max(width, KEEP), 100);
  const h = Math.min(Math.max(height, KEEP), 100);
  return [Math.min(Math.max(left, KEEP - w), 100 - KEEP), Math.min(Math.max(top, 0), 100 - KEEP), w, h];
}

/** Resizing from the right edge, bottom edge or corner; the minimum is in percent of the desktop. */
export function resizeRect(
  [left, top, width, height]: Rect,
  edge: 'e' | 's' | 'se',
  dx: number,
  dy: number,
  min: readonly [number, number],
): Rect {
  const w = edge === 's' ? width : Math.min(Math.max(width + dx, min[0]), 100 - left);
  const h = edge === 'e' ? height : Math.min(Math.max(height + dy, min[1]), 100 - top);
  return [left, top, w, h];
}

/** The snap target under the pointer while dragging, in desktop pixels. */
export function snapZoneAt(x: number, y: number, width: number, height: number): SnapZone | null {
  const left = x <= EDGE;
  const right = x >= width - EDGE;
  if (y <= EDGE && !left && !right) return 'max';
  if (left || right) {
    const side = left ? 'left' : 'right';
    if (y <= CORNER) return `top-${side}`;
    if (y >= height - CORNER) return `bottom-${side}`;
    return side;
  }
  return null;
}

export function zoneRect(zone: SnapZone): Rect {
  switch (zone) {
    case 'left':
      return [0, 0, 50, 100];
    case 'right':
      return [50, 0, 50, 100];
    case 'top-left':
      return [0, 0, 50, 50];
    case 'top-right':
      return [50, 0, 50, 50];
    case 'bottom-left':
      return [0, 50, 50, 50];
    case 'bottom-right':
      return [50, 50, 50, 50];
    case 'max':
      return FULL;
  }
}

/** Drops windows whose session was deleted and tab windows whose tab was closed. */
export function pruneLayout(
  layout: DesktopLayout,
  sessionIds: ReadonlySet<string>,
  tabOpen: (sessionId: string, tabId: string) => boolean,
): DesktopLayout {
  const keep = (win: DesktopWindow): boolean => {
    if (win.kind === 'session') return win.sessionId !== undefined && sessionIds.has(win.sessionId);
    if (win.kind === 'tab') {
      return (
        win.sessionId !== undefined &&
        win.tabId !== undefined &&
        sessionIds.has(win.sessionId) &&
        tabOpen(win.sessionId, win.tabId) &&
        layout.windows.some((entry) => entry.id === sessionWindowId(win.sessionId as string))
      );
    }
    return true;
  };
  if (layout.windows.every(keep)) return layout;
  const windows = layout.windows.filter(keep);
  return { ...layout, windows, z: layout.z.filter((id) => windows.some((win) => win.id === id)) };
}

/**
 * The layout drawn: the saved one adjusted to what exists now. Windows of deleted sessions and closed tabs go,
 * the route's window is there, and Settings or a page only while routed. A removed session's route lingers until
 * the host navigates away, so its window is not reopened: pruning and reopening it would never settle.
 */
export function drawnLayout(
  stored: DesktopLayout,
  routeWindow: DesktopWindow | undefined,
  live:
    | {
        sessionIds: ReadonlySet<string>;
        tabOpen: (sessionId: string, tabId: string) => boolean;
        stepParent?: (sessionId: string) => string | undefined;
      }
    | undefined,
): DesktopLayout {
  let layout = live === undefined ? stored : pruneLayout(stored, live.sessionIds, live.tabOpen);
  if (routeWindow?.kind !== 'settings') layout = closeWindow(layout, 'settings');
  if (routeWindow?.kind !== 'page') layout = closeWindow(layout, 'page');
  const gone =
    live !== undefined && routeWindow?.kind === 'session' && !live.sessionIds.has(routeWindow.sessionId as string);
  if (routeWindow !== undefined && !gone && findWindow(layout, routeWindow.id) === undefined) {
    layout = openWindow(layout, routeWindow);
  }
  return live?.stepParent === undefined ? layout : restackSteps(layout, live.stepParent);
}
/** The widgets to draw: the person's choice, limited to groups that exist, or all of them. */
export function chosenWidgets(layout: DesktopLayout, available: readonly string[]): readonly string[] {
  return layout.widgets === null ? available : layout.widgets.filter((name) => available.includes(name));
}

export function removeWidget(layout: DesktopLayout, name: string, available: readonly string[]): DesktopLayout {
  return { ...layout, widgets: chosenWidgets(layout, available).filter((entry) => entry !== name) };
}

export function addWidget(layout: DesktopLayout, name: string, available: readonly string[]): DesktopLayout {
  const current = chosenWidgets(layout, available);
  return current.includes(name) ? layout : { ...layout, widgets: [...current, name] };
}

export function toggleWidgetExpanded(layout: DesktopLayout, name: string): DesktopLayout {
  const collapsed = layout.collapsed.includes(name)
    ? layout.collapsed.filter((entry) => entry !== name)
    : [...layout.collapsed, name];
  return { ...layout, collapsed };
}

const KINDS: readonly WindowKind[] = ['session', 'tab', 'settings', 'page'];

function parseRect(value: unknown): Rect | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  if (!value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) return undefined;
  return clampRect(value as unknown as Rect);
}

function parseWindow(value: unknown): DesktopWindow | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !KINDS.includes(raw.kind as WindowKind)) return undefined;
  const kind = raw.kind as WindowKind;
  // Settings and pages follow the route; a reload reopens them from it, never from storage.
  if (kind === 'settings' || kind === 'page') return undefined;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : undefined;
  const tabId = typeof raw.tabId === 'string' ? raw.tabId : undefined;
  if (kind === 'session' && (sessionId === undefined || raw.id !== sessionWindowId(sessionId))) return undefined;
  if (kind === 'tab' && (sessionId === undefined || tabId === undefined || raw.id !== tabWindowId(sessionId, tabId)))
    return undefined;
  const rect = parseRect(raw.rect);
  return {
    id: raw.id,
    kind,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(tabId === undefined ? {} : { tabId }),
    ...(rect === undefined ? {} : { rect }),
    ...(raw.minimized === true ? { minimized: true } : {}),
    ...(raw.maximized === true ? { maximized: true } : {}),
  };
}

/** Reads a saved layout, keeping what is valid and dropping the rest; anything unreadable is empty. */
export function parseLayout(raw: string | null): DesktopLayout {
  if (raw === null) return EMPTY_LAYOUT;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return EMPTY_LAYOUT;
  }
  if (typeof value !== 'object' || value === null || (value as { version?: unknown }).version !== 1)
    return EMPTY_LAYOUT;
  const saved = value as Record<string, unknown>;
  const windows: DesktopWindow[] = [];
  for (const entry of Array.isArray(saved.windows) ? saved.windows.slice(0, MAX_WINDOWS) : []) {
    const win = parseWindow(entry);
    if (win !== undefined && !windows.some((existing) => existing.id === win.id)) windows.push(win);
  }
  const ids = windows.map((win) => win.id);
  const savedZ = Array.isArray(saved.z)
    ? saved.z.filter((id): id is string => typeof id === 'string' && ids.includes(id))
    : [];
  const order = [...new Set([...ids.filter((id) => !savedZ.includes(id)), ...savedZ])];
  const widgets = Array.isArray(saved.widgets)
    ? [...new Set(saved.widgets.filter((name): name is string => typeof name === 'string'))]
    : null;
  const collapsed = Array.isArray(saved.collapsed)
    ? [...new Set(saved.collapsed.filter((name): name is string => typeof name === 'string'))]
    : [];
  return { version: 1, windows, z: order, widgets, collapsed, activityHidden: saved.activityHidden === true };
}

/** Settings and page windows follow the route, so they are not saved. */
export function serializeLayout(layout: DesktopLayout): string {
  const windows = layout.windows.filter((win) => win.kind !== 'settings' && win.kind !== 'page');
  return JSON.stringify({ ...layout, windows, z: layout.z.filter((id) => windows.some((win) => win.id === id)) });
}
