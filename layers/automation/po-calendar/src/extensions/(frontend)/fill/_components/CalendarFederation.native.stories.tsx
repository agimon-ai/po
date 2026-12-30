import { useState } from 'react';

import type { CalendarEvent } from '../../../../types/calendar';
import type { CalendarHistoryView } from '../../../../types/calendarApi';
import { CalendarStoryFrame } from '../../../workspaces/sessions/(frontend)/_lib/calendarStoryFrame.native';
import { CalendarEventDetail } from './CalendarEventDetail.native';
import type { CalendarHost, CalendarPartial } from './calendarFederation';
import { CalendarFederationView } from './CalendarFederation.native';

const principal = { issuer: 'https://identity.example', subject: 'person' };
const hosts: CalendarHost[] = [
  { hostId: 'desk', label: 'Desk', person: principal, connected: true },
  { hostId: 'studio', label: 'Studio', person: principal, connected: true },
];
/** Shaped like a listed event, so it carries the server's readable cronLabel. */
const event = (homeHostId: string, title: string): CalendarEvent & { cronLabel: string } => ({
  id: 'daily',
  homeHostId,
  title,
  prompt: 'Summarise today',
  owner: { level: 'global', principal },
  target: { kind: 'existingSession', sessionId: 'session' },
  schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' },
  cronLabel: 'Daily at 9:00 am UTC time',
  status: 'active',
  revision: 1,
  nextDueAt: 1792573200000,
  createdAt: 1792486800000,
  updatedAt: 1792486800000,
});
const events = [event('desk', 'Summarise overnight work'), event('studio', 'Prepare the weekly plan')];
const results: CalendarPartial[] = hosts.map((host, i) => ({
  hostId: host.hostId,
  fetchedAt: 1792486800000,
  status: 'ok',
  items: [events[i]!],
}));
const meta = {
  title: 'Native/Calendar/Federation',
  component: CalendarFederationView,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarFederationView hosts={hosts} events={events} results={results} />
    </CalendarStoryFrame>
  ),
};
export const Light = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarFederationView hosts={hosts} events={events} results={results} />
    </CalendarStoryFrame>
  ),
};
export const Dark = {
  render: () => (
    <CalendarStoryFrame scheme="dark">
      <CalendarFederationView hosts={hosts} events={events} results={results} />
    </CalendarStoryFrame>
  ),
};
export const HostUnavailable = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarFederationView
        hosts={[hosts[0]!, { ...hosts[1]!, connected: false }]}
        events={events}
        results={[
          results[0]!,
          { hostId: 'studio', fetchedAt: 1792486800000, status: 'unavailable', items: [], lastKnown: [events[1]!] },
        ]}
      />
    </CalendarStoryFrame>
  ),
};
export const WorkspaceDenied = {
  render: () => (
    <CalendarStoryFrame>
      <CalendarFederationView
        workspace="Workspace · Po"
        hosts={hosts}
        events={[{ ...events[0]!, owner: { level: 'workspace', workspaceId: 'work' } }]}
        results={[results[0]!, { hostId: 'studio', fetchedAt: 1792486800000, status: 'denied', items: [] }]}
      />
    </CalendarStoryFrame>
  ),
};

export const OfflineLight = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarFederationView
        hosts={hosts}
        events={events}
        results={[
          results[0]!,
          { hostId: 'studio', fetchedAt: 1792486800000, status: 'unavailable', items: [], lastKnown: [events[1]!] },
        ]}
      />
    </CalendarStoryFrame>
  ),
};
export const DeniedLight = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarFederationView
        hosts={hosts}
        events={[]}
        results={[{ hostId: 'studio', fetchedAt: 1792486800000, status: 'denied', items: [] }]}
      />
    </CalendarStoryFrame>
  ),
};
export const EmptyLight = {
  render: () => (
    <CalendarStoryFrame scheme="light">
      <CalendarFederationView hosts={hosts} events={[]} results={[]} />
    </CalendarStoryFrame>
  ),
};
export const EmptyDark = {
  render: () => (
    <CalendarStoryFrame scheme="dark">
      <CalendarFederationView hosts={hosts} events={[]} results={[]} />
    </CalendarStoryFrame>
  ),
};
/** Phase 3 targets (I12, A4, A5): one state-aware primary, the rest in More actions, runs open their session. */
const run = { eventId: 'daily', revision: 1, skippedCount: 0, createdAt: 1792227600000, updatedAt: 1792400400000 };
const runs: CalendarHistoryView = {
  occurrences: [
    { ...run, id: 'r3', state: 'failed', dueAt: 1792400400000, error: 'target-missing' },
    { ...run, id: 'r2', state: 'succeeded', dueAt: 1792314000000, sessionId: 'run-2', summary: 'Digest posted' },
    { ...run, id: 'r1', state: 'succeeded', dueAt: 1792227600000, sessionId: 'run-1' },
  ],
  cursor: 'more',
};
const noop = () => undefined;
const detail = (scheme: 'light' | 'dark', value: CalendarEvent, history: CalendarHistoryView = runs) => (
  <CalendarStoryFrame scheme={scheme}>
    <CalendarEventDetail
      event={value}
      hostLabel="Studio Mac"
      history={history}
      onAction={noop}
      onBack={noop}
      onOpenRun={noop}
      onMoreHistory={noop}
      onAsk={async () => undefined}
    />
  </CalendarStoryFrame>
);
const paused: CalendarEvent = { ...events[0]!, status: 'paused', pauseReason: 'target-missing' };
const managed: CalendarEvent = { ...events[0]!, source: { packageName: '@agimon-ai/po-digest', externalId: 'daily' } };
const finished: CalendarEvent = { ...events[0]!, status: 'cancelled', nextDueAt: null };
export const DetailLight = { render: () => detail('light', events[0]!, { occurrences: [] }) };
export const DetailDark = { render: () => detail('dark', events[0]!, { occurrences: [] }) };
export const DetailWithRunsLight = { render: () => detail('light', events[0]!) };
export const DetailWithRunsDark = { render: () => detail('dark', events[0]!) };
export const DetailPausedLight = { render: () => detail('light', paused) };
export const DetailPausedDark = { render: () => detail('dark', paused) };
export const DetailManagedLight = { render: () => detail('light', managed) };
export const DetailManagedDark = { render: () => detail('dark', managed) };
export const DetailFinishedLight = { render: () => detail('light', finished) };
export const DetailFinishedDark = { render: () => detail('dark', finished) };

/** Two computers paired without an account, each with its own events; new events ask where they go. */
const unlinked: CalendarHost[] = [
  { hostId: 'mbp', label: 'MacBook Pro', connected: true },
  { hostId: 'studio', label: 'Studio Mac', connected: true },
];
const unlinkedEvents = [event('mbp', 'Review notes one'), event('studio', 'Review notes two')];
const unlinkedResults: CalendarPartial[] = unlinked.map((host, i) => ({
  hostId: host.hostId,
  fetchedAt: 1792486800000,
  status: 'ok',
  items: [unlinkedEvents[i]!],
}));
function TwoComputers({ scheme }: { scheme: 'light' | 'dark' }) {
  const [createHost, setCreateHost] = useState('studio');
  return (
    <CalendarStoryFrame scheme={scheme}>
      <CalendarFederationView
        hosts={unlinked}
        events={unlinkedEvents}
        results={unlinkedResults}
        actions={{ create: () => undefined } as never}
        createHost={createHost}
        onCreateHost={setCreateHost}
      />
    </CalendarStoryFrame>
  );
}
export const TwoComputersLight = { render: () => <TwoComputers scheme="light" /> };
export const TwoComputersDark = { render: () => <TwoComputers scheme="dark" /> };
