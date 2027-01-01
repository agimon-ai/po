/**
 * The Home tabs a host serves through `home.tabs/snapshot`, as every client reads them. `po-home` owns
 * the write side and its stricter input schema; clients import this so they need no foundation plugin.
 */
export type HomeWidgetContent =
  | { type: 'text'; text: string }
  | { type: 'list'; rows: { title: string; detail?: string; agent?: string; at?: string }[] }
  | { type: 'progress'; label: string; percent: number }
  | { type: 'stats'; stats: { label: string; value: string }[] };

export interface HomeTabWidget {
  id: string;
  title: string;
  column: 'main' | 'side';
  content: HomeWidgetContent;
  updatedAt: number;
  /** Absent once the session that filled the widget is gone. */
  updatedBy?: string;
}

export interface HomeTabView {
  id: string;
  title: string;
  requestedBy: 'person' | 'assistant';
  widgets: HomeTabWidget[];
}

export interface HomeTabsSnapshot {
  coverage: 'ready' | 'unavailable';
  /** The tabs after Today. Clients always draw Today first themselves. */
  tabs: HomeTabView[];
}

/** Bumped on the host whenever a tab or widget changes. */
export const HOME_TABS_REVISION = 'home-tabs';
export const HOME_TABS_CALL = {
  mount: { scope: 'host' },
  service: 'home.tabs',
  method: 'snapshot',
  input: {},
} as const;

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input);
}
const text = (input: unknown): input is string => typeof input === 'string' && input.length > 0;
const optionalText = (input: unknown) => input === undefined || text(input);

function content(input: unknown): input is HomeWidgetContent {
  if (!record(input)) return false;
  switch (input.type) {
    case 'text':
      return text(input.text);
    case 'list':
      return (
        Array.isArray(input.rows) &&
        input.rows.every(
          (row) =>
            record(row) &&
            text(row.title) &&
            optionalText(row.detail) &&
            optionalText(row.agent) &&
            optionalText(row.at),
        )
      );
    case 'progress':
      return text(input.label) && typeof input.percent === 'number' && input.percent >= 0 && input.percent <= 100;
    case 'stats':
      return (
        Array.isArray(input.stats) && input.stats.every((stat) => record(stat) && text(stat.label) && text(stat.value))
      );
    default:
      return false;
  }
}

function widget(input: unknown): input is HomeTabWidget {
  return (
    record(input) &&
    text(input.id) &&
    text(input.title) &&
    (input.column === 'main' || input.column === 'side') &&
    Number.isFinite(input.updatedAt) &&
    optionalText(input.updatedBy) &&
    content(input.content)
  );
}

/** Null for an unreadable reply. A widget kind this client does not know is left out, and its tab stays. */
export function parseHomeTabsSnapshot(input: unknown): HomeTabsSnapshot | null {
  if (!record(input) || !Array.isArray(input.tabs)) return null;
  if (input.coverage !== 'ready' && input.coverage !== 'unavailable') return null;
  const tabs: HomeTabView[] = [];
  for (const tab of input.tabs as unknown[]) {
    if (!record(tab) || !text(tab.id) || !text(tab.title) || !Array.isArray(tab.widgets)) return null;
    tabs.push({
      id: tab.id,
      title: tab.title,
      requestedBy: tab.requestedBy === 'assistant' ? 'assistant' : 'person',
      widgets: tab.widgets.filter(widget),
    });
  }
  return { coverage: input.coverage, tabs };
}
