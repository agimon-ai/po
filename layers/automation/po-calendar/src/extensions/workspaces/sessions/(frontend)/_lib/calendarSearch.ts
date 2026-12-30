import type { t as translate } from '@agimon-ai/po-core/web';

import type { CalendarEvent } from '../../../../../types/calendar';
import type { CalendarListFilters, CalendarTargetsView } from '../../../../../types/calendarApi';

type Listed = CalendarEvent & { projectedDueAt?: number; occurrences?: number[] };
export interface CalendarFilters {
  query: string;
  workspace: string;
  /** `open` is active or paused; `all` turns the filter off. */
  status: string;
  kind: string;
}
export const CALENDAR_FILTERS: CalendarFilters = { query: '', workspace: 'all', status: 'open', kind: 'all' };

/** The page's filters as list query parameters, which the server applies before paging. */
export function calendarListFilters({ query, workspace, status, kind }: CalendarFilters): CalendarListFilters {
  return {
    ...(query.trim() ? { q: query.trim() } : {}),
    ...(workspace !== 'all' ? { workspace } : {}),
    ...(status !== 'all' ? { status: status as CalendarListFilters['status'] } : {}),
    ...(kind !== 'all' ? { kind: kind as CalendarListFilters['kind'] } : {}),
  };
}

function workspaceName(id: string | undefined, targets?: CalendarTargetsView): string | undefined {
  return id === undefined ? undefined : (targets?.workspaces.find((workspace) => workspace.id === id)?.name ?? id);
}

/** Owner level and the workspace it belongs to, as the page's event tag. */
export function calendarOwnerTag(event: CalendarEvent, t: typeof translate, targets?: CalendarTargetsView): string {
  if (event.owner.level === 'global') return t('calendar.ui.allWorkspaces', 'All workspaces');
  const level =
    event.owner.level === 'workspace'
      ? t('calendar.label.workspace', 'Workspace')
      : t('calendar.label.session', 'Session');
  return `${level} · ${workspaceName(event.owner.workspaceId, targets)}`;
}

/** Every workspace on this host, by name. */
export function calendarWorkspaceOptions(targets?: CalendarTargetsView) {
  return (targets?.workspaces ?? []).map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Consecutive events by local day of their next run; the input is already in time order. */
export function calendarDayGroups<T extends Listed>(
  events: readonly T[],
  now: number,
  locale: string,
  t: typeof translate,
) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const groups: { label: string; events: T[] }[] = [];
  for (const event of events) {
    const day = new Date(event.projectedDueAt ?? event.nextDueAt ?? event.updatedAt);
    day.setHours(0, 0, 0, 0);
    const offset = Math.round((day.getTime() - today.getTime()) / 86_400_000);
    const label =
      offset === 0
        ? t('calendar.ui.today', 'Today')
        : offset === 1
          ? t('calendar.ui.tomorrow', 'Tomorrow')
          : day.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' });
    const last = groups.at(-1);
    if (last?.label === label) last.events.push(event);
    else groups.push({ label, events: [event] });
  }
  return groups;
}

/** Runs per grid day, each a copy of its event projected to that run, in time order. */
export function calendarGridGroups<T extends Listed>(events: readonly T[], days: readonly number[], end: number) {
  const groups = days.map(() => [] as (T & { projectedDueAt: number })[]);
  for (const event of events) {
    for (const at of event.occurrences ?? (event.projectedDueAt === undefined ? [] : [event.projectedDueAt])) {
      const index = days.filter((start) => start <= at).length - 1;
      if (index >= 0 && at < end) groups[index]!.push({ ...event, projectedDueAt: at });
    }
  }
  for (const group of groups) group.sort((a, b) => a.projectedDueAt - b.projectedDueAt);
  return groups;
}
