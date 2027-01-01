import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { Static, TSchema } from 'typebox';
import { Check } from 'typebox/value';

import { AddTab, ApprovedRemoveTab, PutWidget, RemoveTab, RemoveWidget, UpdateTab } from '../../schemas/homeTabs';
import { tabFingerprint, TODAY } from '../homeTabsService';
import type { HomeTabsNamespaceOptions } from './type';

const DECLARATIONS = `type HomeWidgetContent =
  | { type: 'text'; text: string }
  | { type: 'list'; rows: { title: string; detail?: string; agent?: string; at?: string }[] }
  | { type: 'progress'; label: string; percent: number }
  | { type: 'stats'; stats: { label: string; value: string }[] };
interface HomeWidget { id: string; title: string; column: 'main' | 'side'; content: HomeWidgetContent; sessionId: string; updatedAt: number }
interface HomeTab { id: string; title: string; requestedBy: 'person' | 'assistant'; createdAt: number; widgets: HomeWidget[] }
declare const homeTabs: {
  /** The tabs after Today, in order. Today is built in, always first, and not listed. */
  list(): Promise<HomeTab[]>;
  /** Add an empty tab after the others. Ids are lowercase words joined by dashes. Set requestedBy to 'assistant' only when the person did not ask for the tab; the default is 'person'. */
  addTab(input: { id: string; title: string; requestedBy?: 'person' | 'assistant' }): Promise<HomeTab[]>;
  /** Rename or reorder a tab. Position 0 is the first place after Today. */
  updateTab(input: { tabId: string; title?: string; position?: number }): Promise<HomeTab[]>;
  /** Create a widget, or replace the one with this id. Column and position stay as they were when omitted. */
  putWidget(input: { tabId: string; id: string; title: string; column?: 'main' | 'side'; position?: number; content: HomeWidgetContent }): Promise<HomeTab[]>;
  /** Remove one widget. */
  removeWidget(input: { tabId: string; id: string }): Promise<HomeTab[]>;
  /** Remove a tab and its widgets. A tab the person asked for waits for their approval. */
  removeTab(input: { tabId: string }): Promise<HomeTab[]>;
};`;

const detach = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function parse<T extends TSchema>(schema: T, input: unknown, member: string): Static<T> {
  if (!Check(schema, input))
    throw new TypeError(
      `homeTabs.${member} got invalid input. Check discover({ namespace: 'homeTabs' }). Nothing changed.`,
    );
  return input as Static<T>;
}

/**
 * `homeTabs` in code mode. Filling widgets and adding tabs never asks. Removing a tab the person asked for does,
 * and the service checks that again inside the write, so a missing gate cannot remove one.
 */
export function createHomeTabsNamespace(options: HomeTabsNamespaceOptions): PoCodemodeNamespace {
  const service = () => {
    options.assertAvailable();
    const current = options.service();
    if (!current) throw new Error('Home tabs are not available right now. Nothing changed.');
    return current;
  };
  const target = async (input: unknown) => {
    const { tabId } = parse(RemoveTab, input, 'removeTab');
    if (tabId === TODAY) throw new Error('Today is built in and cannot be removed');
    const tab = (await service().list()).find(({ id }) => id === tabId);
    if (!tab) throw new Error(`There is no Home tab '${tabId}'`);
    return tab;
  };
  const removal: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    environmentIndependent: true,
    applies: async (input) => (await target(input)).requestedBy === 'person',
    resolve: async ([input]) => {
      const tab = await target(input);
      return [{ tabId: tab.id, seen: tabFingerprint(tab) }];
    },
    conflictKey: (input) => `home-tab:${(input as { tabId: string }).tabId}`,
    describe: async (input) => {
      const { tabId } = parse(ApprovedRemoveTab, input, 'removeTab');
      const tab = await target({ tabId });
      return {
        source: 'Home',
        title: `Remove the ${tab.title} tab from Home?`,
        summary: 'You asked for this tab. Removing it also removes its widgets, on web and phone.',
        details: [
          { label: 'Tab', value: tab.title },
          { label: 'Widgets', value: tab.widgets.map(({ title }) => title).join(', ') || 'None' },
        ],
      };
    },
  };
  return {
    name: 'homeTabs',
    summary: 'Add Home tabs and fill them with widgets the person sees on web and phone.',
    access: { caller: 'main', childScope: 'session-only', effect: 'write', members: { list: { effect: 'read' } } },
    approval: { removeTab: removal },
    portable: true,
    declarations: DECLARATIONS,
    guide: 'codemode-how-to-home-tabs',
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('homeTabs belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const active = () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('homeTabs run is disposed.');
        return service();
      };
      const list = async () => detach(await active().list());
      return Object.assign(Object.create(null), {
        list,
        addTab: async (input: unknown) => {
          await active().addTab(parse(AddTab, input, 'addTab'));
          return list();
        },
        updateTab: async (input: unknown) => {
          await active().updateTab(parse(UpdateTab, input, 'updateTab'));
          return list();
        },
        putWidget: async (input: unknown) => {
          await active().putWidget(options.sessionId, parse(PutWidget, input, 'putWidget'));
          return list();
        },
        removeWidget: async (input: unknown) => {
          await active().removeWidget(parse(RemoveWidget, input, 'removeWidget'));
          return list();
        },
        removeTab: async (input: unknown) => {
          const current = active();
          if (run.approvedCall) {
            const { tabId, seen } = parse(ApprovedRemoveTab, input, 'removeTab');
            await current.removeTab(tabId, seen);
          } else await current.removeTab(parse(RemoveTab, input, 'removeTab').tabId);
          return list();
        },
      });
    },
  };
}
