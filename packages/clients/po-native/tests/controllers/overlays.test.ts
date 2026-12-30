import { describe, expect, it, vi } from 'vitest';

import { createOverlays } from '../../src/app/controllers/overlays';

const notice = (hostRef: string, id: number) => ({
  hostRef,
  sessionId: 'session-' + id,
  title: 'Notice ' + id,
  body: '',
});

describe('overlays', () => {
  it('shows notices oldest first and keeps the newest eight', () => {
    const overlays = createOverlays();
    const all = Array.from({ length: 10 }, (_, id) => notice('a', id));
    all.forEach(overlays.present);
    expect(overlays.store.state.notices).toEqual(all.slice(2));
  });

  it('dismisses only the exact notice, even beside an identical one', () => {
    const overlays = createOverlays();
    const first = notice('a', 1);
    const twin = notice('a', 1);
    overlays.present(first);
    overlays.present(twin);
    overlays.dismiss(first);
    expect(overlays.store.state.notices).toHaveLength(1);
    expect(overlays.store.state.notices[0]).toBe(twin);
  });

  it('drops the notices of a forgotten computer, and every notice on request', () => {
    const overlays = createOverlays();
    overlays.present(notice('a', 1));
    overlays.present(notice('b', 2));
    overlays.forgetHost('a');
    expect(overlays.store.state.notices.map(({ hostRef }) => hostRef)).toEqual(['b']);
    overlays.clearNotices();
    expect(overlays.store.state.notices).toEqual([]);
  });

  it('opens and closes the drawer without touching notices or repeating an unchanged state', () => {
    const overlays = createOverlays();
    overlays.present(notice('a', 1));
    const { notices } = overlays.store.state;
    overlays.openDrawer();
    expect(overlays.store.state).toEqual({ drawerOpen: true, notices });
    const changed = vi.fn();
    const subscription = overlays.store.subscribe(changed);
    overlays.openDrawer();
    expect(changed).not.toHaveBeenCalled();
    overlays.closeDrawer();
    expect(overlays.store.state.drawerOpen).toBe(false);
    expect(overlays.store.state.notices).toBe(notices);
    subscription.unsubscribe();
  });
});
