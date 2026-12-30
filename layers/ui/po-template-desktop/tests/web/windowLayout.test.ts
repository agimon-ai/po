import { describe, expect, it } from 'vitest';

import {
  EMPTY_LAYOUT,
  addWidget,
  chosenWidgets,
  clampRect,
  closeWindow,
  coveredWindows,
  drawnLayout,
  focusWindow,
  frontWindow,
  minimizeAll,
  minimizeWindow,
  restoreWindows,
  openWindow,
  parseLayout,
  placeWindow,
  pruneLayout,
  raiseSession,
  rectOf,
  restackSteps,
  removeWidget,
  resetPlace,
  resizeRect,
  serializeLayout,
  sessionWindowId,
  slots,
  snapZoneAt,
  stacksOf,
  swapStack,
  tabWindowId,
  toggleMaximize,
  toggleWidgetExpanded,
  zoneRect,
  type DesktopLayout,
  type DesktopWindow,
} from '../../src/extensions/(frontend)/template/_lib/windowLayout';

const session = (id: string): DesktopWindow => ({ id: sessionWindowId(id), kind: 'session', sessionId: id });
const tab = (sessionId: string, tabId: string): DesktopWindow => ({
  id: tabWindowId(sessionId, tabId),
  kind: 'tab',
  sessionId,
  tabId,
});
const open = (...windows: DesktopWindow[]): DesktopLayout => windows.reduce(openWindow, EMPTY_LAYOUT);

describe('covered windows', () => {
  it('freezes a window only while a shown window above wholly covers it', () => {
    const a = sessionWindowId('a');
    const b = sessionWindowId('b');
    const sideBySide = open(session('a'), session('b'));
    expect(coveredWindows(sideBySide, 1440, false)).toEqual(new Set());
    expect(coveredWindows(sideBySide, 1440, true)).toEqual(new Set([a]));
    const maximized = toggleMaximize(sideBySide, b);
    expect(coveredWindows(maximized, 1440, false)).toEqual(new Set([a]));
    expect(coveredWindows(minimizeWindow(maximized, b), 1440, false)).toEqual(new Set());
  });
});

describe('default slots', () => {
  it('fills the desktop with one window and splits it as more open', () => {
    expect(slots(1, 1200)).toEqual([[0, 0, 100, 100]]);
    expect(slots(2, 1200)).toEqual([
      [0, 0, 50, 100],
      [50, 0, 50, 100],
    ]);
    expect(slots(3, 1200)).toEqual([
      [0, 0, 50, 100],
      [50, 0, 50, 50],
      [50, 50, 50, 50],
    ]);
    expect(slots(4, 1200)).toHaveLength(4);
    expect(slots(5, 1200)[4]).toEqual([47, 47, 50, 50]);
  });

  it('puts three side by side on a wide desktop', () => {
    expect(slots(3, 2200).map(([left]) => Math.round(left))).toEqual([0, 33, 67]);
  });

  it('moves the first window from full to the left half when a second session opens', () => {
    const one = open(session('a'));
    expect(rectOf(one, sessionWindowId('a'), 1200)).toEqual([0, 0, 100, 100]);
    const two = openWindow(one, session('b'));
    expect(rectOf(two, sessionWindowId('a'), 1200)).toEqual([0, 0, 50, 100]);
    expect(rectOf(two, sessionWindowId('b'), 1200)).toEqual([50, 0, 50, 100]);
  });

  it('keeps a moved window where the person put it, and resets on request', () => {
    const layout = placeWindow(open(session('a'), session('b')), sessionWindowId('a'), [10, 10, 40, 40]);
    expect(rectOf(layout, sessionWindowId('a'), 1200)).toEqual([10, 10, 40, 40]);
    expect(rectOf(resetPlace(layout, sessionWindowId('a')), sessionWindowId('a'), 1200)).toEqual([0, 0, 50, 100]);
  });

  it('opens settings at its float place without taking a slot', () => {
    const layout = open(session('a'), { id: 'settings', kind: 'settings' });
    expect(rectOf(layout, sessionWindowId('a'), 1200)).toEqual([0, 0, 100, 100]);
    expect(rectOf(layout, 'settings', 1200)).not.toEqual([0, 0, 100, 100]);
  });
});

describe('focus and order', () => {
  it('brings a window to the front and restores it when minimised', () => {
    const layout = minimizeWindow(open(session('a'), session('b')), sessionWindowId('a'));
    expect(frontWindow(layout)?.id).toBe(sessionWindowId('b'));
    const focused = focusWindow(layout, sessionWindowId('a'));
    expect(frontWindow(focused)?.id).toBe(sessionWindowId('a'));
    expect(focused.windows.every((win) => win.minimized !== true)).toBe(true);
  });

  it('returns the same layout when focus changes nothing', () => {
    const layout = open(session('a'));
    expect(focusWindow(layout, sessionWindowId('a'))).toBe(layout);
  });

  it('opening an open window only focuses it', () => {
    const layout = open(session('a'), session('b'));
    const again = openWindow(layout, session('a'));
    expect(again.windows).toHaveLength(2);
    expect(frontWindow(again)?.id).toBe(sessionWindowId('a'));
  });

  it('maximises and restores to the saved place', () => {
    const placed = placeWindow(open(session('a')), sessionWindowId('a'), [5, 5, 30, 30]);
    const max = toggleMaximize(placed, sessionWindowId('a'));
    expect(rectOf(max, sessionWindowId('a'), 1200)).toEqual([0, 0, 100, 100]);
    expect(rectOf(toggleMaximize(max, sessionWindowId('a')), sessionWindowId('a'), 1200)).toEqual([5, 5, 30, 30]);
  });
});

describe('tab windows stack on their session', () => {
  const stacked = open(session('a'), session('b'), tab('a', 'file'));

  it('shares the session window place and sits on top of it', () => {
    expect(rectOf(stacked, tabWindowId('a', 'file'), 1200)).toEqual(rectOf(stacked, sessionWindowId('a'), 1200));
    const stack = stacksOf(stacked).find((entry) => entry.root === sessionWindowId('a'));
    expect(stack?.members.map((win) => win.id)).toEqual([sessionWindowId('a'), tabWindowId('a', 'file')]);
    expect(stacksOf(stacked).map((entry) => entry.root)).toEqual([sessionWindowId('a'), sessionWindowId('b')]);
  });

  it('swaps the stack: the session comes up, the tab goes behind, and the stack is in front', () => {
    const behind = focusWindow(stacked, sessionWindowId('b'));
    const swapped = swapStack(behind, sessionWindowId('a'));
    const stack = stacksOf(swapped).find((entry) => entry.root === sessionWindowId('a'));
    expect(stack?.members.map((win) => win.id)).toEqual([tabWindowId('a', 'file'), sessionWindowId('a')]);
    expect(frontWindow(swapped)?.id).toBe(sessionWindowId('a'));
  });

  it('moves with its session, and moving the tab moves the stack', () => {
    const moved = placeWindow(stacked, tabWindowId('a', 'file'), [20, 20, 40, 40]);
    expect(rectOf(moved, sessionWindowId('a'), 1200)).toEqual([20, 20, 40, 40]);
    expect(rectOf(moved, tabWindowId('a', 'file'), 1200)).toEqual([20, 20, 40, 40]);
  });

  it('closes with its session window', () => {
    const closed = closeWindow(stacked, sessionWindowId('a'));
    expect(closed.windows.map((win) => win.id)).toEqual([sessionWindowId('b')]);
    expect(closed.z).toEqual([sessionWindowId('b')]);
  });

  it('is pruned when its tab closes or its session is deleted', () => {
    expect(pruneLayout(stacked, new Set(['a', 'b']), () => false).windows).toHaveLength(2);
    expect(pruneLayout(stacked, new Set(['b']), () => true).windows.map((win) => win.id)).toEqual([
      sessionWindowId('b'),
    ]);
    expect(pruneLayout(stacked, new Set(['a', 'b']), () => true)).toBe(stacked);
  });
});

describe('geometry', () => {
  it('snaps to halves, quarters and maximise from the edges', () => {
    expect(snapZoneAt(4, 400, 1000, 800)).toBe('left');
    expect(snapZoneAt(996, 400, 1000, 800)).toBe('right');
    expect(snapZoneAt(4, 20, 1000, 800)).toBe('top-left');
    expect(snapZoneAt(996, 790, 1000, 800)).toBe('bottom-right');
    expect(snapZoneAt(500, 4, 1000, 800)).toBe('max');
    expect(snapZoneAt(500, 400, 1000, 800)).toBeNull();
    expect(zoneRect('right')).toEqual([50, 0, 50, 100]);
    expect(zoneRect('bottom-left')).toEqual([0, 50, 50, 50]);
  });

  it('keeps a title on screen after the desktop shrinks', () => {
    expect(clampRect([150, -20, 40, 40])).toEqual([90, 0, 40, 40]);
    expect(clampRect([-80, 50, 40, 40])).toEqual([-30, 50, 40, 40]);
  });

  it('resizes from the right and bottom within the minimum and the desktop', () => {
    expect(resizeRect([10, 10, 40, 40], 'e', 100, 100, [20, 20])).toEqual([10, 10, 90, 40]);
    expect(resizeRect([10, 10, 40, 40], 'se', -50, -50, [20, 20])).toEqual([10, 10, 20, 20]);
  });
});

describe('widgets', () => {
  const available = ['agents', 'tasks', 'git'];

  it('shows every group until the person chooses', () => {
    expect(chosenWidgets(EMPTY_LAYOUT, available)).toEqual(available);
    const removed = removeWidget(EMPTY_LAYOUT, 'tasks', available);
    expect(chosenWidgets(removed, available)).toEqual(['agents', 'git']);
    expect(chosenWidgets(addWidget(removed, 'tasks', available), available)).toEqual(['agents', 'git', 'tasks']);
  });

  it('starts open and folds one widget at a time', () => {
    const folded = toggleWidgetExpanded(EMPTY_LAYOUT, 'git');
    expect(folded.collapsed).toEqual(['git']);
    expect(toggleWidgetExpanded(folded, 'git').collapsed).toEqual([]);
  });

  it('skips a chosen group no plugin declares any more', () => {
    expect(chosenWidgets({ ...EMPTY_LAYOUT, widgets: ['gone', 'git'] }, available)).toEqual(['git']);
  });
});

describe('saved layout', () => {
  it('round-trips, without route windows', () => {
    const layout = {
      ...placeWindow(
        open(session('a'), tab('a', 'file'), { id: 'settings', kind: 'settings' }),
        sessionWindowId('a'),
        [1, 2, 30, 40],
      ),
      widgets: ['git'],
      collapsed: ['git'],
      activityHidden: true,
    };
    const reloaded = parseLayout(serializeLayout(layout));
    expect(reloaded.windows.map((win) => win.id)).toEqual([sessionWindowId('a'), tabWindowId('a', 'file')]);
    expect(reloaded.z).toEqual([sessionWindowId('a'), tabWindowId('a', 'file')]);
    expect(rectOf(reloaded, sessionWindowId('a'), 1200)).toEqual([1, 2, 30, 40]);
    expect(reloaded.widgets).toEqual(['git']);
    expect(reloaded.collapsed).toEqual(['git']);
    expect(reloaded.activityHidden).toBe(true);
  });

  it('is empty when unreadable and drops invalid windows', () => {
    expect(parseLayout(null)).toBe(EMPTY_LAYOUT);
    expect(parseLayout('{not json')).toBe(EMPTY_LAYOUT);
    expect(parseLayout(JSON.stringify({ version: 2, windows: [] }))).toBe(EMPTY_LAYOUT);
    const parsed = parseLayout(
      JSON.stringify({
        version: 1,
        windows: [
          { id: 'session:a', kind: 'session', sessionId: 'a', rect: [0, 0, 'x', 1] },
          { id: 'session:b', kind: 'session', sessionId: 'other' },
          { id: 'nope', kind: 'unknown' },
          { id: 'session:a', kind: 'session', sessionId: 'a' },
        ],
        z: ['missing', 'session:a'],
        widgets: 'all',
      }),
    );
    expect(parsed.windows).toEqual([{ id: 'session:a', kind: 'session', sessionId: 'a' }]);
    expect(parsed.z).toEqual(['session:a']);
    expect(parsed.widgets).toBeNull();
  });
});

describe('drawn layout', () => {
  const live = (...ids: string[]) => ({ sessionIds: new Set(ids), tabOpen: () => true });

  it('settles while the route still names a removed session', () => {
    const stored = open(session('gone'), session('kept'));
    const drawn = drawnLayout(stored, session('gone'), live('kept'));
    expect(drawn.windows.map((win) => win.id)).toEqual([sessionWindowId('kept')]);
    // Saving the drawn layout and drawing again changes nothing, so the save effect stops.
    expect(drawnLayout(drawn, session('gone'), live('kept'))).toBe(drawn);
  });

  it('opens the route window of a live session, and any before the sessions load', () => {
    expect(drawnLayout(EMPTY_LAYOUT, session('a'), live('a')).windows.map((win) => win.id)).toEqual([
      sessionWindowId('a'),
    ]);
    expect(drawnLayout(EMPTY_LAYOUT, session('a'), undefined).windows).toHaveLength(1);
  });
});

describe('Home', () => {
  it('steps every shown window aside for Home and brings back only those', () => {
    const layout = minimizeWindow(open(session('a'), session('b'), session('c')), sessionWindowId('c'));
    const { layout: home, hidden } = minimizeAll(layout);
    expect(hidden).toEqual([sessionWindowId('a'), sessionWindowId('b')]);
    expect(home.windows.every((win) => win.minimized === true)).toBe(true);
    const back = restoreWindows(home, hidden);
    expect(back.windows.map((win) => win.minimized === true)).toEqual([false, false, true]);
    expect(minimizeAll(home).hidden).toEqual([]);
  });
});

describe('workflow step windows', () => {
  // `s1` and `s2` are steps of the workflow session `flow`.
  const parent = (id: string) => (id === 's1' || id === 's2' ? 'flow' : undefined);
  const stacked = () =>
    restackSteps(open(session('other'), session('flow'), session('s1'), session('s2'), tab('s1', 'log')), parent);

  it('stacks a workflow, its steps and a step tab as one, in one slot', () => {
    const layout = stacked();
    expect(stacksOf(layout).map((stack) => [stack.root, stack.members.length])).toEqual([
      [sessionWindowId('other'), 1],
      [sessionWindowId('flow'), 4],
    ]);
    expect(rectOf(layout, sessionWindowId('s1'), 1200)).toEqual(rectOf(layout, sessionWindowId('flow'), 1200));
    expect(rectOf(layout, sessionWindowId('flow'), 1200)).toEqual([50, 0, 50, 100]);
    expect(restackSteps(layout, parent)).toBe(layout);
  });

  it('closes a step with its own tabs and keeps its siblings', () => {
    const ids = closeWindow(stacked(), sessionWindowId('s1')).windows.map((win) => win.id);
    expect(ids).toEqual([sessionWindowId('other'), sessionWindowId('flow'), sessionWindowId('s2')]);
  });

  it('closes the whole stack with the workflow window, and only windows', () => {
    expect(closeWindow(stacked(), sessionWindowId('flow')).windows.map((win) => win.id)).toEqual([
      sessionWindowId('other'),
    ]);
  });

  it('minimises, restores and swaps the stack together', () => {
    const down = minimizeWindow(stacked(), sessionWindowId('s2'));
    expect(down.windows.filter((win) => win.minimized === true)).toHaveLength(4);
    const up = focusWindow(down, sessionWindowId('flow'));
    expect(up.windows.some((win) => win.minimized === true)).toBe(false);
    expect(frontWindow(swapStack(up, sessionWindowId('flow')))?.id).not.toBe(frontWindow(up)?.id);
  });

  it('shows the routed session in its stack, keeping its own tab on top of it', () => {
    const back = raiseSession(stacked(), sessionWindowId('flow'));
    expect(frontWindow(back)?.id).toBe(sessionWindowId('flow'));
    const step = raiseSession(back, sessionWindowId('s1'));
    expect(frontWindow(step)?.id).toBe(tabWindowId('s1', 'log'));
    expect(raiseSession(step, sessionWindowId('s1'))).toBe(step);
  });

  it('lets a step stand alone without its workflow window, and never reads a saved link', () => {
    const alone = restackSteps(open(session('s1')), parent);
    expect(alone.windows[0]?.stackOn).toBeUndefined();
    const saved = parseLayout(serializeLayout(stacked()));
    expect(saved.windows.every((win) => win.stackOn === undefined)).toBe(true);
  });

  it('stays drawn when a step session is removed', () => {
    const live = { sessionIds: new Set(['other', 'flow', 's2']), tabOpen: () => true, stepParent: parent };
    const drawn = drawnLayout(stacked(), session('flow'), live);
    expect(drawn.windows.map((win) => win.id)).toEqual([
      sessionWindowId('other'),
      sessionWindowId('flow'),
      sessionWindowId('s2'),
    ]);
    expect(drawnLayout(drawn, session('flow'), live)).toBe(drawn);
  });
});
