import { Button, Input } from '@agimon-ai/po-web-components';
import { Fragment, useState, type ReactNode } from 'react';

import { searchCrew } from '../_domain/crew';

export interface StudioStation {
  id: string;
  /** Zero-based settled position. Overflow has no position. */
  slot: number | null;
  name: string;
  status: string;
  tone: 'working' | 'attention' | 'failure' | 'neutral';
  shortcut?: number;
  portrait?: ReactNode;
  profileName?: string;
  detail?: string;
  workspaceId?: string | null;
  workspace?: string;
  identity?: ReactNode;
  /** Names of the work under this member, so a search for a workflow finds who runs it. */
  keywords?: readonly string[];
}

export interface StudioFloorProps {
  stations: readonly StudioStation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

const toneDots = {
  working: <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-po-green" />,
  attention: <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-po-magenta" />,
  failure: <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-po-red" />,
  neutral: <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-po-dim" />,
};

export function StationButton({
  station,
  selectedId,
  onSelect,
}: Pick<StudioFloorProps, 'selectedId' | 'onSelect'> & { station: StudioStation }) {
  return (
    <button
      type="button"
      aria-current={selectedId === station.id || undefined}
      onClick={() => onSelect(station.id)}
      className="flex min-h-11 w-full min-w-11 items-center gap-3 rounded-xl border border-transparent p-2 text-left text-po-hi hover:bg-po-deep focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green aria-current:border-po-green aria-current:bg-po-deep"
    >
      {station.portrait}
      <span className="min-w-0 flex-1 text-sm">
        <span className="block font-semibold [overflow-wrap:anywhere]">{station.name}</span>
        {station.detail && <span className="block break-words text-xs text-po-dim">{station.detail}</span>}
        <span className="flex items-center gap-1 text-xs">
          {toneDots[station.tone]}
          <span className="truncate">{station.status}</span>
        </span>
      </span>
      {station.shortcut && (
        <kbd className="rounded-md border border-po-border px-1.5 py-0.5 text-xs text-po-dim">{station.shortcut}</kbd>
      )}
    </button>
  );
}

export interface RosterProps extends StudioFloorProps {
  general?: readonly StudioStation[];
  canReview?: (id: string) => boolean;
  onReview?: (id: string, trigger: HTMLElement) => void;
  emptyMessage?: string;
  sections?: (
    items: StudioStation[],
  ) => { title?: string; data: readonly StudioStation[]; headings: ReadonlyMap<string, string> }[];
  reviewAction?: (id: string) => ReactNode;
  actions?: (id: string) => ReactNode;
  /** What a crew member has under their row, such as their workflows. */
  below?: (id: string) => ReactNode;
}

export function StationRoster({
  stations,
  general = [],
  selectedId,
  onSelect,
  canReview,
  onReview,
  emptyMessage,
  sections,
  reviewAction,
  actions,
  below,
}: RosterProps) {
  const [query, setQuery] = useState('');
  const visible = searchCrew(stations, general, query);
  const counts = new Map<string, number>();
  for (const item of [...visible.stations, ...visible.general]) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  function row(item: StudioStation) {
    const review = reviewAction?.(item.id);
    return (
      <div
        key={item.id}
        className={`flex min-w-0 flex-wrap items-center gap-1 rounded-xl border ${selectedId === item.id ? 'border-po-green bg-po-deep' : 'border-transparent hover:bg-po-deep'}`}
      >
        <div className="relative flex min-h-11 min-w-32 flex-1 items-center gap-3 p-2 text-po-hi">
          {item.portrait}
          <div className="min-w-0 flex-1 text-sm">
            <button
              type="button"
              aria-current={selectedId === item.id || undefined}
              onClick={() => onSelect(item.id)}
              className="block text-left font-semibold [overflow-wrap:anywhere] after:absolute after:inset-0 after:rounded-xl focus-visible:after:outline"
            >
              {item.name}
              {((counts.get(item.name) ?? 0) > 1 || item.detail) && (
                <span className="block text-xs font-normal text-po-dim">
                  {[item.detail, (counts.get(item.name) ?? 0) > 1 && item.id].filter(Boolean).join(' · ')}
                </span>
              )}
            </button>
            <div className="flex flex-wrap items-center gap-1 text-xs">
              {item.identity && <>{item.identity} · </>}
              {review ?? (
                <>
                  {!item.identity && toneDots[item.tone]}
                  <span className="truncate">{item.status}</span>
                </>
              )}
            </div>
          </div>
          {item.shortcut && (
            <kbd className="rounded-md border border-po-border px-1.5 py-0.5 text-xs text-po-dim">{item.shortcut}</kbd>
          )}
        </div>
        {onReview && canReview?.(item.id) && (
          <Button
            id={'review-' + item.id}
            className="min-h-11"
            aria-label={'Review approval for ' + item.name}
            onClick={(event) => onReview(item.id, event.currentTarget)}
          >
            Review
          </Button>
        )}
        {actions?.(item.id)}
      </div>
    );
  }
  return (
    <section aria-label="Sessions" className="flex min-h-0 flex-col gap-2 py-2">
      <Input
        type="search"
        aria-label="Search sessions"
        placeholder="Search sessions"
        value={query}
        className="min-h-11 rounded-xl"
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      {!visible.stations.length && !visible.general.length && (
        <output>
          {emptyMessage ??
            (query ? 'No matching sessions.' : 'No sessions yet. Start a new session to meet your crew.')}
        </output>
      )}
      {sections ? (
        sections([...visible.stations, ...visible.general]).map(({ title, data, headings }) => (
          <Fragment key={data[0]?.id}>
            {title && <h3 className="pt-1 font-semibold">{title}</h3>}
            {data.map((item) => (
              <Fragment key={item.id}>
                {headings.has(item.id) && (
                  <h4 className="text-sm font-medium text-po-dim">
                    {headings.get(item.id) === 'personal' ? 'Personal' : 'Shared'}
                  </h4>
                )}
                {row(item)}
                {below?.(item.id)}
              </Fragment>
            ))}
          </Fragment>
        ))
      ) : (
        <>
          {visible.stations.map(row)}
          {visible.general.length > 0 && <h3 className="font-medium">General</h3>}
          {visible.general.map(row)}
        </>
      )}
    </section>
  );
}
