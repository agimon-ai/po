import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, asc, eq } from 'drizzle-orm';

import type { Model } from './model';

type Tables = Model['sqlite'];
export type TabRow = Tables['tabs']['$inferSelect'];
export type WidgetRow = Tables['widgets']['$inferSelect'];

/** Plain reads and writes. Limits and ordering rules live in the service, inside one transaction. */
export function createStore(tx: ScopedPoDbTransaction) {
  const { db, tables } = tx.query<Model>('home-tabs');
  const { tabs, widgets } = tables;
  return {
    async tabs(): Promise<TabRow[]> {
      return db.select().from(tabs).orderBy(asc(tabs.position), asc(tabs.id));
    },
    async widgets(tabId?: string): Promise<WidgetRow[]> {
      return db
        .select()
        .from(widgets)
        .where(tabId === undefined ? undefined : eq(widgets.tabId, tabId))
        .orderBy(asc(widgets.position), asc(widgets.id));
    },
    async addTab(row: TabRow) {
      await db.insert(tabs).values(row);
    },
    async updateTab(id: string, changes: Partial<Pick<TabRow, 'title' | 'position'>>) {
      await db.update(tabs).set(changes).where(eq(tabs.id, id));
    },
    async removeTab(id: string) {
      await db.delete(widgets).where(eq(widgets.tabId, id));
      await db.delete(tabs).where(eq(tabs.id, id));
    },
    async putWidget(row: WidgetRow) {
      const { tabId: _tab, id: _id, ...changes } = row;
      await db
        .insert(widgets)
        .values(row)
        .onConflictDoUpdate({ target: [widgets.tabId, widgets.id], set: changes });
    },
    async removeWidget(tabId: string, id: string) {
      await db.delete(widgets).where(and(eq(widgets.tabId, tabId), eq(widgets.id, id)));
    },
  };
}
