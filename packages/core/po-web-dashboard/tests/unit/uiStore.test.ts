import { afterEach, describe, expect, it, vi } from 'vitest';

async function load(dock: string | null = null, tabs: string | null = null, unavailable = false) {
  vi.resetModules();
  const storage = {
    getItem: vi.fn((key: string) => {
      if (unavailable) throw new Error('storage denied');
      return key === 'po.web.dock' ? dock : key === 'po.web.dock-tab.v2' ? tabs : 'legacy-global';
    }),
    setItem: vi.fn(() => {
      if (unavailable) throw new Error('storage denied');
    }),
  };
  vi.stubGlobal('window', { localStorage: storage });
  return { ...(await import('../../src/web/stores/uiStore')), storage };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('persistent dock preferences', () => {
  it.each([
    [null, null, true, false, {}],
    ['closed', '{"s1":"context","s2":"  ","s3":7}', false, true, { s1: 'context' }],
    ['open', 'not json', true, true, {}],
    ['unknown', '["context"]', true, true, {}],
  ] as const)('restores dock %s and tabs %s', async (dock, tabs, dockOpen, dockChosen, dockTabs) => {
    const { uiStore } = await load(dock, tabs);
    expect(uiStore.state).toEqual({ dockOpen, dockChosen, dockTabs });
  });

  it('reads each session separately and falls back to Activity, ignoring the old global key', async () => {
    const { uiStore, dockTabFor } = await load(null, '{"s1":"context"}');
    expect(dockTabFor(uiStore.state, 's1')).toBe('context');
    expect(dockTabFor(uiStore.state, 's2')).toBe('activity');
    expect(dockTabFor(uiStore.state, null)).toBe('activity');
  });

  it('persists picks per session while preserving state identity for unchanged preferences', async () => {
    const { uiStore, setDockOpen, setDockTab, storage } = await load('open', '{"s1":"activity"}');
    const initial = uiStore.state;
    setDockOpen(true);
    setDockTab('s1', 'activity');
    expect(uiStore.state).toBe(initial);
    setDockOpen(false);
    setDockTab('s2', 'context');
    expect(uiStore.state).toEqual({ dockOpen: false, dockChosen: true, dockTabs: { s1: 'activity', s2: 'context' } });
    expect(storage.setItem.mock.calls).toEqual([
      ['po.web.dock', 'open'],
      ['po.web.dock', 'closed'],
      ['po.web.dock-tab.v2', '{"s1":"activity","s2":"context"}'],
    ]);
  });

  it('marks the dock chosen on a first visit once the person opens it, even to its default', async () => {
    const { uiStore, setDockOpen } = await load();
    expect(uiStore.state.dockChosen).toBe(false);
    setDockOpen(true);
    expect(uiStore.state).toMatchObject({ dockOpen: true, dockChosen: true });
  });

  it('forgets the stalest session once fifty are remembered', async () => {
    const { uiStore, setDockTab } = await load();
    for (let index = 0; index < 50; index += 1) setDockTab(`s${index}`, 'context');
    setDockTab('s0', 'activity');
    setDockTab('s50', 'context');
    const sessions = Object.keys(uiStore.state.dockTabs);
    expect(sessions).toHaveLength(50);
    expect(sessions).not.toContain('s1');
    expect(uiStore.state.dockTabs.s0).toBe('activity');
    expect(sessions.at(-1)).toBe('s50');
  });

  it('keeps preferences usable in memory when browser storage is unavailable', async () => {
    const { uiStore, setDockOpen, setDockTab } = await load(null, null, true);
    expect(uiStore.state).toEqual({ dockOpen: true, dockChosen: false, dockTabs: {} });
    setDockOpen(false);
    setDockTab('s1', 'plugin-tab');
    expect(uiStore.state).toEqual({ dockOpen: false, dockChosen: true, dockTabs: { s1: 'plugin-tab' } });
  });
});
