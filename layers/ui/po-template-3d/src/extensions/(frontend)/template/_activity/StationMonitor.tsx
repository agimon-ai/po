import { Button, Input } from '@agimon-ai/po-web-components';
import {
  sessionDisplayName,
  sessionsStore,
  setDockOpen,
  setDockTab,
  setPendingNoticeFocus,
  splitHostId,
  watchDashboardTranscriptReadOnly,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard';
import { SessionTranscriptView } from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { attentionTotals } from '../_domain/attention';
import { useStudioAttention } from './useStudioAttention';

interface MonitorProps {
  pinned: string[];
  setPins: (pins: string[]) => void;
  onReview: (sessionId: string, trigger: HTMLElement) => void;
  workspaceId: string | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function StationMonitor({ workspaceId, selectedId, onSelect, pinned, setPins, onReview }: MonitorProps) {
  const { order, byId } = useStore(sessionsStore);
  const workspaces = useStore(workspacesStore, (state) => state.byId);
  const sessions = order.flatMap((id) => {
    const summary = byId[id]?.summary;
    if (!summary) return [];
    const parent = summary.workspaceId;
    const general = !parent || workspaces[parent]?.kind === 'session';
    return (general ? null : parent) === workspaceId ? [summary] : [];
  });
  const cards = useStudioAttention(sessions);
  const totals = attentionTotals([...cards.values()]);
  const [query, setQuery] = useState('');
  const visible = sessions.filter((row) =>
    [row.name, sessionDisplayName(row), row.profile?.name, row.id].some((value) =>
      value?.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );
  let approvals = 0,
    questions = 0;
  for (const row of sessions) {
    const card = cards.get(row.id)!;
    approvals += card.groups.get('approval') ?? 0;
    if (card.focusedDialog || (card.residualWaitingCount > 0 && row.awaitingInput && !card.groups.has('feedback')))
      questions++;
  }
  const [replace, setReplace] = useState<string>();

  const pins = pinned.filter((id) => cards.has(id) && !splitHostId(id));
  const candidate = replace && replace !== selectedId && cards.has(replace) && pins.length === 2 ? replace : undefined;
  const name = (id: string) => sessionDisplayName(byId[id]!.summary);
  function openGroup(sessionId: string, destination: string, trigger: HTMLElement) {
    if (destination === 'approval') {
      onReview(sessionId, trigger);
      return;
    }
    setPendingNoticeFocus({ sessionId, destination });
    setDockTab(sessionId, 'activity');
    setDockOpen(true);
    onSelect(sessionId);
  }
  return (
    <div className="min-h-0 overflow-y-auto p-4 text-po-hi [&_button]:min-h-11" data-studio-monitor>
      <div className="grid grid-cols-1 gap-3">
        <output className="flex flex-wrap gap-2">
          <span>
            {approvals} {approvals === 1 ? 'approval' : 'approvals'}
          </span>
          <span>
            {questions} {questions === 1 ? 'question' : 'questions'}
          </span>
          <span className={totals.failed ? 'text-po-red' : undefined}>{totals.failed} failed</span>
          <span>{totals.offline} offline</span>
        </output>
        <Input
          type="search"
          aria-label="Search sessions"
          placeholder="Search sessions"
          className="min-h-11"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <p className="text-po-dim">Read-only · {pins.length} of 2 pinned</p>
        {candidate && (
          <section className="flex flex-wrap items-center gap-2 rounded-xl border border-po-border bg-po-panel p-3">
            <h2 className="mr-auto">Make room for {name(candidate)}?</h2>
            {pins.map((id) => (
              <Button
                key={id}
                variant="outline"
                onClick={() => {
                  setPins(pins.map((pin) => (pin === id ? candidate : pin)));
                  setReplace(undefined);
                }}
              >
                Replace {name(id)}
              </Button>
            ))}
            <Button variant="ghost" onClick={() => setReplace(undefined)}>
              Cancel
            </Button>
          </section>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          {pins.map((id) => (
            <section
              key={id}
              className="flex h-64 min-w-0 flex-col overflow-hidden rounded-xl border border-po-border bg-po-bg"
            >
              <header className="flex items-center gap-2 border-b border-po-border-soft px-4 py-2">
                <Button
                  className="mr-auto min-w-0 truncate font-semibold text-po-hi"
                  variant="link"
                  onClick={() => onSelect(id)}
                >
                  {name(id)}
                </Button>
                <Button
                  variant="ghost"
                  aria-label={'Unpin ' + name(id)}
                  onClick={() => {
                    setReplace(undefined);
                    setPins(pins.filter((pin) => pin !== id));
                  }}
                >
                  Unpin
                </Button>
              </header>
              <div className="relative flex min-h-0 flex-1 flex-col">
                <SessionTranscriptView
                  sessionId={id}
                  options={{ compact: true }}
                  watch={watchDashboardTranscriptReadOnly}
                />
              </div>
            </section>
          ))}
        </div>
        <section className="rounded-xl border border-po-border bg-po-bg p-4">
          {!visible.length && <output>{sessions.length ? 'No matching sessions.' : 'No sessions yet.'}</output>}
          {visible
            .sort((a, b) => Number(pins.includes(b.id)) - Number(pins.includes(a.id)))
            .map(({ id, name, awaitingInput }) => {
              const card = cards.get(id)!;
              const remote = splitHostId(id);

              return (
                <div
                  key={id}
                  className="flex min-h-12 flex-wrap items-center gap-2 border-b border-po-border-soft py-1"
                >
                  <button
                    type="button"
                    className="mr-auto min-w-0 break-words text-left font-semibold text-po-hi"
                    onClick={() => onSelect(id)}
                  >
                    {name}
                    {!remote && !card.failed && !card.offline && (
                      <small className="block text-po-dim">{card.status}</small>
                    )}
                  </button>
                  {!remote && !pins.includes(id) && id !== selectedId && (
                    <Button
                      variant="ghost"
                      aria-label={'Pin ' + name}
                      onClick={() => (pins.length === 2 ? setReplace(id) : setPins([...pins, id]))}
                    >
                      Pin
                    </Button>
                  )}
                  {card.failed && <span className="text-po-red">Failed</span>}
                  {card.offline && <span className="text-po-dim">Offline (cached)</span>}
                  {remote ? (
                    <>
                      <span className="text-sm text-po-dim">
                        {!card.failed && !card.offline ? card.status + ' · ' : ''}Summary only
                      </span>
                      <Button variant="outline" onClick={() => onSelect(id)}>
                        Open to connect
                      </Button>
                    </>
                  ) : (
                    <>
                      {[...card.groups].map(([group, count]) => (
                        <Button
                          key={group}
                          id={'studio-monitor-' + id + '-' + group}
                          aria-label={group === 'approval' ? 'Queue for ' + name : undefined}
                          variant="ghost"
                          className="min-h-11 text-po-magenta"
                          onClick={(event) => openGroup(id, group, event.currentTarget)}
                        >
                          {count} {group}
                          {group === 'approval' && count > 1 ? 's' : ''}
                          {card.offline ? ' (cached)' : ''}
                        </Button>
                      ))}
                      {(card.focusedDialog || card.residualWaitingCount > 0 || card.failed) && (
                        <Button variant="outline" onClick={() => onSelect(id)}>
                          {card.focusedDialog || (awaitingInput && !card.groups.has('feedback'))
                            ? 'Answer question'
                            : 'Open session'}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              );
            })}
        </section>
      </div>
    </div>
  );
}
