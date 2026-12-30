import type { TransientTab } from '@agimon-ai/po-core/web';
import { Sheet, SheetContent, SheetTitle } from '@agimon-ai/po-web-components';
import { sessionStoreFor } from '@agimon-ai/po-web-dashboard';
import { act, useEffect, useState } from 'react';
import { expect } from 'vitest';

// Like tasksTab, every factory call owns a new panel type and navigation lifetime.
export function tasksFixture(id: string) {
  let renders = 0;
  const counts = { factories: 0, mounts: 0, cleanups: 0, holds: 0, releases: 0, queries: 0, reads: 0 };
  function transientTab(initial = 'list'): TransientTab {
    counts.factories++;
    function TasksPanel() {
      renders++;
      const [route, setRoute] = useState(initial);
      useEffect(() => {
        counts.mounts++;
        counts.holds++;
        counts.queries++;
        let live = true;
        queueMicrotask(() => {
          if (live) counts.reads++;
        });
        return () => {
          live = false;
          counts.releases++;
          counts.cleanups++;
        };
      }, []);
      return (
        <Sheet open>
          <SheetContent data-testid="tasks-portal" aria-describedby={undefined}>
            <SheetTitle>Tasks</SheetTitle>
            <button onClick={() => setRoute('detail #7')}>{route}</button>
          </SheetContent>
        </Sheet>
      );
    }
    return { id, label: 'Tasks', panel: TasksPanel };
  }
  async function expectStable(sessionId: string) {
    const portal = () => document.querySelector<HTMLElement>('[data-testid="tasks-portal"]')!;
    const sheet = portal();
    const button = sheet.querySelector('button')!;
    await act(async () => button.click());
    button.focus();
    sheet.scrollTop = 81;
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe('detail #7');
    expect(counts.reads).toBeGreaterThan(0);
    const beforeUpdates = renders;
    const baseline = { ...counts };
    const store = sessionStoreFor(sessionId);
    const original = store.state;
    try {
      await act(async () => store.setState((state) => ({ ...state, statuses: { plan: 'running' } })));
      await act(async () => store.setState((state) => ({ ...state, widgets: ['progress'] })));
      await act(async () => store.setState((state) => ({ ...state, statuses: { plan: 'done' } })));
    } finally {
      await act(async () => store.setState(() => original));
    }
    expect(renders).toBeGreaterThan(beforeUpdates);
    expect(counts).toEqual(baseline);
    expect(portal()).toBe(sheet);
    expect(sheet.scrollTop).toBe(81);
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe('detail #7');
  }
  return { transientTab, expectStable };
}
