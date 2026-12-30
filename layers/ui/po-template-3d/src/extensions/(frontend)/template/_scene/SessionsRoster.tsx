import { railWork, type WebTemplateRail } from '@agimon-ai/po-core/web';
import { Button, MessageIcon } from '@agimon-ai/po-web-components';
import {
  crewPortrait,
  groupRailSessions,
  railSummaries,
  sessionsStore,
  splitHostId,
} from '@agimon-ai/po-web-dashboard';
import { RailSessionWork, useRailWorkOpen } from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { useStudioAttention } from '../_activity/useStudioAttention';
import { StationRoster, type RosterProps, type StudioStation } from '../_views/StudioTwoDFloorView';
import { SessionActions } from './SessionActions';

interface Props extends RosterProps {
  rail: WebTemplateRail;
  workspaceId: string | null;
  dismiss: () => void;
  onCreate?: () => void;
}

const workspaceLabel = ({ kind, legacy, name }: WebTemplateRail['workspaces'][number]): string =>
  kind === 'session' || legacy ? 'General' : name;

export function SessionsRoster({
  rail,
  workspaceId,
  dismiss,
  onCreate,
  stations,
  general = [],
  selectedId,
  onSelect,
  onReview,
}: Props) {
  const [scope, setScope] = useState('');
  const [filter, setFilter] = useState('All');
  const summaries = useStore(railSummaries, (state) => state);
  const byId = useStore(sessionsStore, (state) => state.byId);
  const { isOpen, toggle } = useRailWorkOpen();
  // Workflow steps and sub sessions belong to a crew member; they are not crew of their own.
  const { work, ownerOf } = railWork(rail.workspaces.flatMap((group) => group.sessions));
  const generalIds = new Set(general.map((row) => row.id));
  const local = new Map([...stations, ...general].map((row) => [row.id, row]));
  const entries = new Map(
    rail.workspaces.flatMap((group) => group.sessions.map((session) => [session.id, { session, group }] as const)),
  );
  const rows: StudioStation[] = [];
  const other: StudioStation[] = [];
  const ids = Array.from(new Set([...entries.keys(), ...local.keys()]));
  ids.sort((a, b) => (entries.get(b)?.session.lastActivityAt ?? 0) - (entries.get(a)?.session.lastActivityAt ?? 0));
  for (const id of ids) {
    if (ownerOf.has(id)) continue;
    const station = local.get(id);
    const { session, group } = entries.get(id) ?? {};
    const parent = group
      ? group.legacy || group.kind === 'session'
        ? null
        : group.id
      : generalIds.has(id)
        ? null
        : workspaceId;
    if (scope && scope !== (parent === null ? 'general' : 'workspace:' + parent)) continue;
    const running = session?.running ?? (session?.statusTone === 'running' || station?.tone === 'working');
    const busy = running || (work.get(id)?.running ?? 0) > 0;
    if (filter !== 'All' && (filter === 'Running') !== busy) continue;
    if (!session && !station) continue;
    const name = session?.identity?.name ?? station?.name ?? session!.name;
    const profileName = station?.profileName ?? session?.profile?.label;
    const workspace = parent === null ? 'General' : group?.name;
    const hostId = splitHostId(id)?.hostId;
    const host = hostId && (rail.coordinatorHosts?.find((item) => item.hostId === hostId)?.label ?? hostId);
    const row: StudioStation = station ?? {
      id,
      name,
      profileName,
      slot: null,
      tone:
        session?.statusTone === 'failed'
          ? 'failure'
          : session?.waitingCount
            ? 'attention'
            : running
              ? 'working'
              : 'neutral',
      status: session?.status || (running ? 'Running' : 'Recent'),
      portrait: (
        <img
          alt=""
          className="size-8 rounded-full bg-po-deep"
          src={session?.profile?.avatarUrl ?? crewPortrait(profileName ?? name, 'face').src}
        />
      ),
    };
    const role = session?.identity
      ? session.identity.role
      : session?.coordinator
        ? 'Coordinator'
        : session?.assistant
          ? 'Assistant'
          : undefined;
    const label = session?.profile?.label ?? profileName;
    (parent === null ? other : rows).push({
      ...row,
      name,
      workspaceId: parent,
      workspace,
      keywords: work.get(id)?.entries.flatMap((entry) => [entry.name, ...entry.children.map((child) => child.name)]),
      detail: host,
      portrait: role ? (
        row.portrait
      ) : (
        <span className="flex size-8 shrink-0 items-center justify-center text-po-dim">
          <MessageIcon aria-hidden className="size-5" />
        </span>
      ),
      identity:
        role ??
        (label && (
          <>
            <span className="shrink-0 [&>img]:size-4">{row.portrait}</span>
            {label}
          </>
        )),
    });
  }
  const cards = useStudioAttention([...rows, ...other].flatMap(({ id }) => (byId[id] ? [byId[id].summary] : [])));
  const groups = rail.workspaces.filter((group) => !group.legacy && group.kind !== 'session');
  const unavailable = groups.find((group) => scope === 'workspace:' + group.id && !group.available);
  return (
    <div className="min-h-0 overflow-y-auto px-4 py-3" data-studio-roster>
      <div className="flex flex-wrap items-center gap-1">
        {['All', 'Running', 'Recent'].map((label) => (
          <Button
            key={label}
            className="min-h-11 rounded-xl"
            aria-pressed={filter === label}
            variant={filter === label ? 'primary' : 'ghost'}
            onClick={() => setFilter(label)}
          >
            {label}
          </Button>
        ))}
        <select
          className="ml-auto min-h-11 max-w-full rounded-xl border border-po-border bg-po-bg px-2 text-sm text-po-hi"
          aria-label="Workspace filter"
          value={scope}
          onChange={(event) => {
            setScope(event.target.value);
            setFilter('All');
          }}
        >
          <option value="">All workspaces</option>
          {groups.map((group) => (
            <option key={group.id} value={'workspace:' + group.id}>
              {group.name}
            </option>
          ))}
          <option value="general">General</option>
        </select>
      </div>
      {unavailable && <output>{unavailable.name} is unavailable.</output>}
      <StationRoster
        key={scope}
        sections={(items) => {
          const grouped = new Map<string | null | undefined, StudioStation[]>();
          for (const item of items) {
            const group = grouped.get(item.workspaceId) ?? [];
            group.push(item);
            grouped.set(item.workspaceId, group);
          }
          return Array.from(grouped.values(), (group) => {
            const { data, headings } = groupRailSessions(
              group.map((item) => ({ ...item, nested: false })),
              summaries,
            );
            return { title: group[0]?.workspace, data, headings };
          });
        }}
        stations={rows}
        general={other}
        selectedId={selectedId}
        onSelect={onSelect}
        emptyMessage={ids.length ? 'No matching sessions.' : 'No sessions yet.'}
        below={(id) => {
          const entry = entries.get(id);
          if (!entry) return null;
          return (
            <RailSessionWork
              session={entry.session}
              work={work.get(id)}
              open={isOpen(id)}
              onToggle={toggle}
              onOpen={onSelect}
              renderRow={(target, line) => (
                <div
                  className={`group relative flex min-w-0 items-center rounded-lg ${
                    selectedId === target.id ? 'bg-po-deep' : 'hover:bg-po-deep'
                  }`}
                >
                  <Button
                    variant="ghost"
                    size="card"
                    aria-current={selectedId === target.id || undefined}
                    className="min-w-0 flex-1 rounded-lg px-2 py-1.5 hover:bg-transparent"
                    onClick={() => onSelect(target.id)}
                  >
                    {line}
                  </Button>
                  <span className="absolute right-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-data-[state=open]:opacity-100 pointer-coarse:opacity-100">
                    <SessionActions
                      rail={rail}
                      session={target}
                      workspace={workspaceLabel(entry.group)}
                      dismiss={dismiss}
                    />
                  </span>
                </div>
              )}
              className="pb-2 pl-6"
              toggleClassName="min-h-11"
              listClassName="pl-4"
            />
          );
        }}
        reviewAction={(id) => {
          const approvals = cards.get(id)?.groups.get('approval') ?? 0;
          if (!approvals || !onReview || splitHostId(id)) return null;
          const row = entries.get(id)?.session;
          const name = row?.identity?.name ?? byId[id]?.summary.name ?? row?.name;
          return (
            <button
              type="button"
              id={'review-' + id}
              className="relative z-10 inline-flex items-center gap-1 text-xs hover:underline"
              aria-label={'Queue for ' + name}
              onClick={(event) => onReview(id, event.currentTarget)}
            >
              <span aria-hidden className="size-2 rounded-full bg-po-magenta" />
              {approvals} {approvals === 1 ? 'approval' : 'approvals'}
            </button>
          );
        }}
        actions={(id) => {
          const entry = entries.get(id);
          const card = cards.get(id);
          return (
            <>
              {card?.focusedDialog ||
              (card?.residualWaitingCount && byId[id]?.summary.awaitingInput && !card.groups.has('feedback')) ? (
                <Button variant="ghost" className="min-h-11" onClick={() => onSelect(id)}>
                  Question
                </Button>
              ) : null}
              {entry && (
                <SessionActions
                  rail={rail}
                  session={entry.session}
                  workspace={workspaceLabel(entry.group)}
                  dismiss={dismiss}
                />
              )}
            </>
          );
        }}
      />
      {onCreate && (
        <Button className="min-h-11 w-full" onClick={onCreate}>
          New session
        </Button>
      )}
    </div>
  );
}
