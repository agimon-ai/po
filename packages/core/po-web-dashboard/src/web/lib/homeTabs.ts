import type { HomeTabsSnapshot, HomeTabView } from '@agimon-ai/po-core/sessionProtocol';
import { parseHomeGridContribution, parseHomeTabContribution } from '@agimon-ai/po-core/web';

import { splitHostId } from './hostIdentity';

/** Today is built in on every client, so no host can send, move or remove it. */
export const HOME_TODAY_TAB = 'today';

export interface HomeTabEntry {
  /** The tab's name in Home's address. Unique across computers, which can both have a tab called Launch. */
  key: string;
  label: string;
  tab: HomeTabView;
}

/** The tabs after Today, in each computer's order. Undefined while no computer can serve any, so Home stays plain. */
export function homeTabEntries(
  hosts: readonly { id: string; name: string }[],
  snapshots: Readonly<Record<string, HomeTabsSnapshot>>,
): HomeTabEntry[] | undefined {
  const ready = hosts.filter(({ id }) => snapshots[id]?.coverage === 'ready');
  if (ready.length === 0) return undefined;
  const several = ready.filter(({ id }) => snapshots[id]!.tabs.length > 0).length > 1;
  return ready.flatMap(({ id, name }) =>
    snapshots[id]!.tabs.map((tab) => ({
      key: `${id}.${tab.id}`,
      label: several ? `${tab.title} · ${name}` : tab.title,
      tab,
    })),
  );
}

export interface HomePluginTab {
  key: string;
  /** The supplying plugin's own id and its fill id, which name the tab's translation. */
  pluginId: string;
  id: string;
  title: string;
}

interface HomeFill {
  pluginId: string;
  id: string;
  order?: number;
  data?: unknown;
}

/**
 * The tabs plugins add to Home. Computers that share a plugin share its tab, and each tile inside keeps its
 * own computer. Saved tab keys start with a computer's id and a dot, so the prefix keeps the two apart.
 */
export function homePluginTabs(fills: readonly HomeFill[]): HomePluginTab[] {
  const tabs = new Map<string, HomePluginTab & { order: number }>();
  for (const fill of fills) {
    const data = parseHomeTabContribution(fill.data);
    if (data === null) continue;
    const pluginId = splitHostId(fill.pluginId)?.localId ?? fill.pluginId;
    const key = `plugin:${pluginId}.${fill.id}`;
    if (!tabs.has(key)) tabs.set(key, { key, pluginId, id: fill.id, title: data.title, order: fill.order ?? 1000 });
  }
  return [...tabs.values()]
    .sort((left, right) => left.order - right.order || left.key.localeCompare(right.key))
    .map(({ order: _order, ...tab }) => tab);
}

/** Where a `po-home.grid` tile sits: the tab it names, or Today when it names none or that tab is not installed. */
export function homeGridTab(data: unknown, tabs: readonly HomePluginTab[]): string {
  const tab = parseHomeGridContribution(data)?.tab;
  const key = tab === undefined ? undefined : `plugin:${tab}`;
  return key !== undefined && tabs.some((entry) => entry.key === key) ? key : HOME_TODAY_TAB;
}

/** A clock time today, and the date with it on any other day, so an old widget never looks fresh. */
export function homeWidgetTime(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const today = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(undefined, {
    ...(today ? {} : { month: 'short', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}
