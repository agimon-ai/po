import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { usePoDb, type ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { HomeWidgetContent } from '../../schemas/homeTabs';
import { createStore, type TabRow, type WidgetRow } from '../homeTabsStore';
import { PO_HOME_TABS_CONTRACT, type HomeTab, type HomeTabsService } from './type';

export { PO_HOME_TABS_CONTRACT, type HomeTab, type HomeTabsService, type HomeWidget } from './type';

/** The built-in first tab. It is never stored, so no write can move, rename or remove it. */
export const TODAY = 'today';
export const MAX_TABS = 8;
export const MAX_WIDGETS = 12;

const UNCHANGED = 'Nothing changed.';

/** Everything the approval card shows. Widget contents refresh often and do not void an approval. */
export function tabFingerprint(tab: HomeTab): string {
  const widgets = tab.widgets
    .map(({ id, title }) => ({ id, title }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return JSON.stringify([tab.createdAt, tab.title, widgets]);
}

function project(tab: TabRow, widgets: readonly WidgetRow[]): HomeTab {
  return {
    id: tab.id,
    title: tab.title,
    requestedBy: tab.requestedBy === 'assistant' ? 'assistant' : 'person',
    createdAt: tab.createdAt,
    widgets: widgets
      .filter(({ tabId }) => tabId === tab.id)
      .map(({ id, title, column, content, sessionId, updatedAt }) => ({
        id,
        title,
        column: column === 'side' ? 'side' : 'main',
        content: JSON.parse(content) as HomeWidgetContent,
        sessionId,
        updatedAt,
      })),
  };
}

export function createHomeTabsService(database: ScopedPoDbNamespace, now: () => number = Date.now): HomeTabsService {
  const listeners = new Set<() => void>();
  type Store = ReturnType<typeof createStore>;
  const write = async (change: (store: Store) => Promise<void>) => {
    await database.transaction((tx) => change(createStore(tx)));
    for (const listener of listeners) listener();
  };
  const find = async (store: Store, tabId: string) => {
    if (tabId === TODAY) throw new Error(`Today is built in and cannot be changed. ${UNCHANGED}`);
    const tabs = await store.tabs();
    const tab = tabs.find(({ id }) => id === tabId);
    if (!tab) throw new Error(`There is no Home tab '${tabId}'. ${UNCHANGED}`);
    return { tab, tabs };
  };
  return {
    async list() {
      return database.transaction(async (tx) => {
        const store = createStore(tx);
        const [tabs, widgets] = [await store.tabs(), await store.widgets()];
        return tabs.map((tab) => project(tab, widgets));
      });
    },
    addTab: ({ id, title, requestedBy = 'person' }) =>
      write(async (store) => {
        if (id === TODAY) throw new Error(`Today is built in. ${UNCHANGED}`);
        const tabs = await store.tabs();
        if (tabs.some((tab) => tab.id === id)) throw new Error(`Home tab '${id}' already exists. ${UNCHANGED}`);
        if (tabs.length >= MAX_TABS) throw new Error(`Home holds at most ${MAX_TABS} added tabs. ${UNCHANGED}`);
        const position = Math.max(-1, ...tabs.map((tab) => tab.position)) + 1;
        await store.addTab({ id, title: title.trim(), requestedBy, position, createdAt: now() });
      }),
    updateTab: ({ tabId, title, position }) =>
      write(async (store) => {
        const { tab, tabs } = await find(store, tabId);
        if (title !== undefined) await store.updateTab(tabId, { title: title.trim() });
        if (position === undefined) return;
        const order = tabs.filter(({ id }) => id !== tabId);
        order.splice(position, 0, tab);
        for (const [index, { id }] of order.entries()) await store.updateTab(id, { position: index });
      }),
    putWidget: (sessionId, { tabId, id, title, column, position, content }) =>
      write(async (store) => {
        await find(store, tabId);
        const widgets = await store.widgets(tabId);
        const current = widgets.find((widget) => widget.id === id);
        if (!current && widgets.length >= MAX_WIDGETS)
          throw new Error(`A Home tab holds at most ${MAX_WIDGETS} widgets. ${UNCHANGED}`);
        await store.putWidget({
          tabId,
          id,
          title: title.trim(),
          column: column ?? current?.column ?? 'main',
          position: position ?? current?.position ?? Math.max(-1, ...widgets.map((widget) => widget.position)) + 1,
          content: JSON.stringify(content),
          sessionId,
          updatedAt: now(),
        });
      }),
    removeWidget: ({ tabId, id }) =>
      write(async (store) => {
        await find(store, tabId);
        if (!(await store.widgets(tabId)).some((widget) => widget.id === id))
          throw new Error(`There is no widget '${id}' in '${tabId}'. ${UNCHANGED}`);
        await store.removeWidget(tabId, id);
      }),
    removeTab: (tabId, approvedSeen) =>
      write(async (store) => {
        const { tab } = await find(store, tabId);
        const current = project(tab, await store.widgets(tabId));
        if (approvedSeen === undefined) {
          if (current.requestedBy === 'person')
            throw new Error(`The person asked for '${current.title}', so they must approve removing it. ${UNCHANGED}`);
        } else if (approvedSeen !== tabFingerprint(current))
          throw new Error(`'${current.title}' changed after the person approved. ${UNCHANGED} Ask again.`);
        await store.removeTab(tabId);
      }),
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Publishes the service while the database is bound. Tabs belong to the host, so they outlive their sessions. */
export function bindHomeTabs(
  scope: PoServerScopeService,
  unavailable: (message: string) => void,
  changed: () => void = () => undefined,
) {
  return usePoDb(scope, {
    onUnavailable: unavailable,
    onBind: (connection) => {
      const service = createHomeTabsService(connection);
      service.onChanged(changed);
      const release = scope.provide(PO_HOME_TABS_CONTRACT, service);
      // A client that read before the database was bound got nothing, so it reads again.
      changed();
      return release;
    },
  });
}
