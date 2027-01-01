import type { HomeTabsSnapshot, HomeTabView } from '@agimon-ai/po-core/sessionProtocol';

/** Today is built in on every client, so no host can send, move or remove it. */
export const HOME_TODAY_TAB = 'today';

export interface HomeTabEntry {
  /** Unique across computers; two computers can both have a tab called Launch. */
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
      key: JSON.stringify([id, tab.id]),
      label: several ? `${tab.title} · ${name}` : tab.title,
      tab,
    })),
  );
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
