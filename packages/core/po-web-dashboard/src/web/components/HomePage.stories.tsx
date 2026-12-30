import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Switch } from '@agimon-ai/po-web-components';
import {
  Badge,
  Button,
  CalendarIcon,
  EmptyState,
  FolderIcon,
  MessageIcon,
  MonitorIcon,
  Panel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TaskIcon,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { type CSSProperties, useRef, useState } from 'react';

import { type DashboardTileView } from './DashboardTileGrid.tsx';
import { HomeView } from './HomePage.tsx';
import { StoryFrame, storyTheme } from './Story.fixture.tsx';

const meta = { title: 'Web/Components/HomePage', component: HomeView, tags: ['style-system', 'mockup'] };
export default meta;

function Rows({ rows }: { rows: readonly string[] }) {
  return (
    <ul className="space-y-3 text-base text-po-text">
      {rows.map((row) => (
        <li key={row} className="break-words">
          {row}
        </li>
      ))}
    </ul>
  );
}

function LegacyCard() {
  return (
    <Panel>
      <div className="px-4 py-3 text-base font-semibold text-po-hi">Unsendbox</div>
      <p className="border-t border-po-border-soft px-4 py-3 text-base text-po-text">Two mailboxes connected.</p>
    </Panel>
  );
}

const tiles: DashboardTileView[] = [
  {
    id: 'calendar',
    title: 'Calendar',
    size: 'wide',
    icon: CalendarIcon,
    body: <Rows rows={['09:00 · Triage inbox', '11:00 · Review changes', 'Thu 14:30 · Ship release notes']} />,
  },
  { id: 'tasks', title: 'Tasks', size: 'small', icon: TaskIcon, body: <Badge tone="green">All caught up</Badge> },
  {
    id: 'projects',
    title: 'Products',
    size: 'tall',
    icon: FolderIcon,
    body: <Rows rows={['Agiflow', 'Unsendbox', 'Search Console', 'Product knowledge']} />,
  },
  {
    id: 'work',
    title: 'Recent work',
    size: 'large',
    body: (
      <Rows
        rows={['Po finished the release notes.', 'The inbox is ready for a look.', 'Search performance is up to date.']}
      />
    ),
  },
];

function TilePreview({ narrow = false }: { narrow?: boolean }) {
  const [opened, setOpened] = useState(false);
  const entries = tiles.map((tile) =>
    tile.id === 'calendar'
      ? { ...tile, onOpen: () => setOpened(true), body: opened ? <p role="status">Calendar opened.</p> : tile.body }
      : tile,
  );
  return <HomeView tiles={entries} {...(narrow ? { onShowSessions: () => undefined } : {})} />;
}

export const Playground = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <TilePreview />
    </StoryFrame>
  ),
};
export const MainOnly = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView tiles={tiles.filter((tile) => tile.size !== 'small')} />
    </StoryFrame>
  ),
};
export const Empty = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView tiles={[]} />
    </StoryFrame>
  ),
};
export const Narrow = {
  parameters: { viewport: { width: 390, height: 844 } },
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <TilePreview narrow />
    </StoryFrame>
  ),
};
export const LegacyCards = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView tiles={[...tiles.slice(0, 2), { id: 'legacy', size: 'wide', legacy: true, body: <LegacyCard /> }]} />
    </StoryFrame>
  ),
};
export const LongTitles = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView
        tiles={[
          { ...tiles[1]!, id: 'long-title', title: 'Search performance for the Agiflow product workspace' },
          { ...tiles[0]!, title: 'Calendar and upcoming product milestones' },
        ]}
      />
    </StoryFrame>
  ),
};
export const Loading = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView tiles={[]} emptyTitle="Loading apps" emptyDescription="Your Home is getting ready." />
    </StoryFrame>
  ),
};
export const Offline = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView
        tiles={[]}
        emptyTitle="This computer is offline"
        emptyDescription="Apps will return when it reconnects."
      />
    </StoryFrame>
  ),
};
export const Error = {
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView
        tiles={[]}
        emptyTitle="Apps could not load"
        emptyDescription="Reconnect to this computer and try again."
      />
    </StoryFrame>
  ),
};
export const Dark = {
  render: () => {
    const theme = builtinTheme('po-nord-dark');
    return (
      <div style={{ ...themeCssVariables(theme!), colorScheme: 'dark' } as CSSProperties}>
        <StoryFrame className="min-h-screen w-screen bg-po-bg">
          <TilePreview />
        </StoryFrame>
      </div>
    );
  },
};

const emptyApps: DashboardTileView[] = [
  {
    id: 'agiflow',
    title: 'Agiflow',
    icon: WorkflowIcon,
    column: 'main',
    body: (
      <EmptyState title="No queues yet" description="Queues from Agiflow will appear here.">
        <Button variant="outline">Open Agiflow</Button>
      </EmptyState>
    ),
  },
  {
    id: 'calendar',
    title: 'Calendar',
    icon: CalendarIcon,
    column: 'side',
    body: (
      <EmptyState title="Nothing scheduled" description="Scheduled prompts and workflows will appear here.">
        <Button variant="outline">Open Calendar</Button>
      </EmptyState>
    ),
  },
  {
    id: 'unsendbox',
    title: 'Unsendbox',
    icon: MessageIcon,
    column: 'main',
    body: (
      <EmptyState title="Choose a mailbox" description="Choose which mailboxes Po can use.">
        <Badge tone="green">Account connected</Badge>
        <Button variant="outline">Choose mailboxes</Button>
      </EmptyState>
    ),
  },
];

function EmptyAppsPreview({ dark = false, title = 'Home' }: { dark?: boolean; title?: string }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  return (
    <div style={{ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties}>
      <StoryFrame className="min-h-screen w-screen bg-po-bg">
        <HomeView title={title} tiles={emptyApps} />
      </StoryFrame>
    </div>
  );
}
export const PluginEmptyStates = { render: () => <EmptyAppsPreview /> };
export const PluginEmptyStatesDark = { render: () => <EmptyAppsPreview dark /> };
export const WorkspacePluginEmptyStatesDark = { render: () => <EmptyAppsPreview dark title="Agiflow" /> };
export const PluginEmptyStatesNarrow = {
  parameters: { viewport: { width: 390, height: 844 } },
  render: () => <EmptyAppsPreview />,
};

export const AllHosts = {
  name: 'Home: all hosts',
  render: () => (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <HomeView
        hosts={[
          { id: 'desk', name: 'Desk' },
          { id: 'studio', name: 'Studio' },
        ]}
        tiles={tiles.map((tile, index) => ({
          ...tile,
          hostId: index % 2 === 0 ? 'desk' : 'studio',
          body: (
            <>
              <Badge>{index % 2 === 0 ? 'Desk' : 'Studio'}</Badge>
              {tile.body}
            </>
          ),
        }))}
      />
    </StoryFrame>
  ),
};

// The renderer currently rejects punctuation in display names.
export const AllHostsCapture = { ...AllHosts, name: 'All hosts capture' };

function ReportingAttention({ partial = false }: { partial?: boolean }) {
  const [review, setReview] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <main className="min-h-screen w-screen bg-po-bg">
      <div hidden={review}>
        <HomeView
          tiles={[
            {
              id: 'reporting',
              title: 'Attention',
              size: 'wide',
              icon: TaskIcon,
              body: (
                <div className="grid gap-2 justify-items-start">
                  <Badge tone="magenta">Owner decision</Badge>
                  <p>Review reporting change on Studio Mac</p>
                  <p className="text-po-dim">Platform proposed a change to its workspace members.</p>
                  {partial ? (
                    <p className="text-po-dim">Work Laptop is offline. Some hosts could not be checked.</p>
                  ) : null}
                  <Button variant="primary" className="min-h-11" ref={trigger} onClick={() => setReview(true)}>
                    Review change
                  </Button>
                </div>
              ),
            },
          ]}
        />
      </div>
      {review ? (
        <Panel className="m-4 grid justify-items-start gap-3 p-4">
          <h2 className="font-semibold">Review on Studio Mac</h2>
          <p>
            Platform · <code>ws_platform_01</code>
          </p>
          <p>Build retained. Docs added. Legacy removed.</p>
          <Button
            className="min-h-11"
            onClick={() => {
              setReview(false);
              requestAnimationFrame(() => trigger.current?.focus());
            }}
          >
            Back to Home
          </Button>
        </Panel>
      ) : null}
    </main>
  );
}

export const HostReviewAttention = { render: () => <ReportingAttention /> };
export const HostReviewPartial = { render: () => <ReportingAttention partial /> };

const attentionItems = [
  {
    kind: 'Mention',
    author: 'Priya Nair',
    message: '@Alex Can you check the rollout dates?',
    session: 'Launch checklist',
    time: '09:42',
  },
  {
    kind: 'Direct reply',
    author: 'Sam Okafor',
    message: 'The interview notes are ready for review.',
    session: 'Customer interviews',
    time: '09:31',
  },
  {
    kind: 'Approval',
    author: 'Release assistant',
    message: 'Publish release notes to the team?',
    session: 'Release notes',
    time: '09:18',
  },
];
function Attention({ empty = false, partial = false }: { empty?: boolean; partial?: boolean }) {
  const [offline, setOffline] = useState(partial);
  const [item, setItem] = useState<(typeof attentionItems)[number]>();
  const [decision, setDecision] = useState('');
  const rows = empty ? [] : attentionItems.filter((row) => !decision || row.kind !== 'Approval');
  if (item)
    return (
      <>
        <Button variant="ghost" className="min-h-11" onClick={() => setItem(undefined)}>
          ← Back to Home
        </Button>
        <p className="text-po-dim">Acme Cloud / Launch / {item.session}</p>
        <h1 className="text-xl font-semibold text-po-hi">{item.kind}</h1>
        <Panel className="grid gap-3 p-5 border-po-green">
          <h2 className="font-semibold">
            {item.author} · {item.time}
          </h2>
          <p>{item.message}</p>
          {item.kind === 'Approval' &&
            (decision ? (
              <p role="status">{decision} · Revision 4</p>
            ) : (
              <>
                <Badge tone="magenta">Owner only · You can decide</Badge>
                <p>Revision 4 adds the May launch dates. All 12 Acme members will see the notes.</p>
                <div className="flex flex-wrap gap-2">
                  <Button variant="primary" className="min-h-11" onClick={() => setDecision('Approved')}>
                    Approve publication
                  </Button>
                  <Button variant="outline" className="min-h-11" onClick={() => setDecision('Declined')}>
                    Decline
                  </Button>
                </div>
              </>
            ))}
        </Panel>
      </>
    );
  return (
    <>
      <p className="text-po-dim">Home / Alex Chen</p>
      <h1 className="text-xl font-semibold text-po-hi">Attention</h1>
      {offline && (
        <Panel className="flex flex-wrap items-center justify-between gap-2 bg-po-tint-yellow p-3">
          <p role="status">Mini Studio is offline. Only Acme Cloud is included.</p>
          <Button variant="outline" className="min-h-11" onClick={() => setOffline(false)}>
            Retry
          </Button>
        </Panel>
      )}
      {!rows.length ? (
        <Panel className="p-6">
          <h2 className="font-semibold">You’re caught up</h2>
          <p>New mentions, direct replies and approvals will appear here.</p>
        </Panel>
      ) : (
        <>
          <p>
            {rows.length} attention items · 1 mention, 1 direct reply{!decision ? ', 1 approval' : ''}
          </p>
          <Panel className="divide-y divide-po-border-soft">
            {rows.map((row) => (
              <article key={row.kind} className="flex flex-wrap items-center gap-3 p-4">
                <div className="grid grow gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={row.kind === 'Approval' ? 'magenta' : 'blue'}>{row.kind}</Badge>
                    <h2 className="font-semibold text-po-hi">{row.author}</h2>
                    <span className="text-po-dim">{row.time}</span>
                  </div>
                  <p>{row.message}</p>
                  <p className="text-po-dim">Acme Cloud / Launch / {row.session}</p>
                </div>
                <Button
                  className="min-h-11"
                  variant={row.kind === 'Approval' ? 'primary' : 'outline'}
                  onClick={() => setItem(row)}
                >
                  {row.kind === 'Approval' ? 'Review as owner' : 'Open message'}
                </Button>
              </article>
            ))}
          </Panel>
        </>
      )}
    </>
  );
}
function Notifications({ session = false }: { session?: boolean }) {
  const [local, setLocal] = useState(session);
  const [mode, setMode] = useState('Follow global');
  const [enabled, setEnabled] = useState([true, true, false, true]);
  return (
    <>
      <p className="text-po-dim">{local ? 'Acme Cloud / Launch / Launch checklist' : 'Settings / All hosts'}</p>
      <h1 className="text-xl font-semibold text-po-hi">{local ? 'Session notifications' : 'Notifications'}</h1>
      {local ? (
        <>
          <p>Only this session changes. Other sessions keep your global settings.</p>
          <Panel className="grid gap-2 p-3">
            {['Follow global', 'All activity', 'Mute session'].map((value) => (
              <Button
                key={value}
                className="min-h-12 justify-start"
                variant={mode === value ? 'primary' : 'ghost'}
                aria-pressed={mode === value}
                onClick={() => setMode(value)}
              >
                {value}
              </Button>
            ))}
          </Panel>
        </>
      ) : (
        <Panel className="divide-y divide-po-border-soft">
          {['Direct @mentions', 'Direct replies', 'All team activity', 'Hide People-only text on lock screen'].map(
            (label, index) => (
              <label key={label} className="flex min-h-12 items-center justify-between gap-4 p-4">
                {label}
                <Switch
                  aria-label={label}
                  checked={enabled[index]}
                  onCheckedChange={(checked) => setEnabled(enabled.map((v, i) => (i === index ? checked : v)))}
                />
              </label>
            ),
          )}
        </Panel>
      )}
      <Button className="min-h-11" variant="outline" onClick={() => setLocal(!local)}>
        {local ? 'Global settings' : 'Launch checklist · ' + mode}
      </Button>
    </>
  );
}
function Landing({ revoked = false }: { revoked?: boolean }) {
  const [state, setState] = useState(revoked ? 'revoked' : 'offline');
  if (state === 'home') return <Attention />;
  return (
    <>
      <p className="text-po-dim">Notifications</p>
      {state === 'found' ? (
        <>
          <h1 className="text-xl font-semibold text-po-hi">Launch checklist</h1>
          <p>Acme Cloud / Launch · 6 pages earlier</p>
          <Panel className="grid gap-2 border-po-green p-4">
            <Badge tone="violet">People-only</Badge>
            <h2 className="font-semibold">Priya Nair · 09:42</h2>
            <p>{attentionItems[0]!.message}</p>
          </Panel>
        </>
      ) : (
        <>
          <h1 className="text-xl font-semibold text-po-hi">
            {revoked ? 'Access revoked' : 'Message unavailable offline'}
          </h1>
          <p>
            {revoked
              ? 'You no longer have access. Po stopped reconnecting.'
              : 'Reconnect to Acme Cloud to open the original message.'}
          </p>
          {!revoked && (
            <Button className="min-h-11" variant="primary" onClick={() => setState('found')}>
              Retry
            </Button>
          )}
        </>
      )}
      <Button className="min-h-11" variant={revoked ? 'primary' : 'outline'} onClick={() => setState('home')}>
        Back to Home
      </Button>
    </>
  );
}
function candidate(content: import('react').ReactNode, dark = false) {
  return (
    <main
      data-theme={dark ? 'dark' : 'light'}
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen w-screen bg-po-bg p-6 text-base text-po-text"
    >
      <div className="mx-auto grid max-w-3xl gap-4">{content}</div>
    </main>
  );
}

export const AttentionMentionsRepliesAndApprovals = { render: () => candidate(<Attention />, false) };
export const AttentionMentionsRepliesAndApprovalsDark = { render: () => candidate(<Attention />, true) };
export const AttentionEmpty = { render: () => candidate(<Attention empty />, false) };
export const AttentionEmptyDark = { render: () => candidate(<Attention empty />, true) };
export const AttentionPartialOffline = { render: () => candidate(<Attention partial />, false) };
export const AttentionPartialOfflineDark = { render: () => candidate(<Attention partial />, true) };
export const GlobalNotificationSettings = { render: () => candidate(<Notifications />, false) };
export const GlobalNotificationSettingsDark = { render: () => candidate(<Notifications />, true) };
export const SessionNotificationOverride = { render: () => candidate(<Notifications session />, false) };
export const SessionNotificationOverrideDark = { render: () => candidate(<Notifications session />, true) };
export const LandingRetryableOffline = { render: () => candidate(<Landing />, false) };
export const LandingRetryableOfflineDark = { render: () => candidate(<Landing />, true) };
export const LandingTerminalRevoked = { render: () => candidate(<Landing revoked />, false) };
export const LandingTerminalRevokedDark = { render: () => candidate(<Landing revoked />, true) };

const admittedHosts = [
  { name: 'Studio Mac', sessions: ['Review release notes', 'Plan the next sprint'] },
  { name: 'Travel Mac', sessions: ['Update the help guide'] },
  { name: 'Lab', sessions: [] },
];
function HomeInventory({ initial }: { initial: 'connected' | 'error' | 'reconnecting' | 'empty' }) {
  const [filter, setFilter] = useState(initial === 'empty' ? 'Lab' : 'Travel Mac');
  const [unavailable, setUnavailable] = useState(initial === 'error');
  const [reconnecting, setReconnecting] = useState(initial === 'reconnecting');
  const [opened, setOpened] = useState('');
  if (opened)
    return (
      <>
        <Button className="min-h-11 justify-self-start" variant="outline" onClick={() => setOpened('')}>
          Back to Home
        </Button>
        <h1 className="text-xl font-semibold text-po-hi">{opened}</h1>
      </>
    );
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-po-hi">Home</h1>
        <Select value={filter} onValueChange={setFilter}>
          <SelectTrigger
            aria-label="Filter by host"
            className="min-h-11 rounded-lg border border-po-border-soft bg-po-panel px-3"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="All locations">All locations</SelectItem>
            {admittedHosts.map((host) => (
              <SelectItem key={host.name} value={host.name}>
                {host.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {unavailable && (
        <Panel
          role="status"
          className="flex flex-wrap items-center gap-3 bg-po-panel/80 px-4 py-3 text-sm text-po-text"
        >
          <MonitorIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
          <span>Po Cloud is offline</span>
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 font-medium text-po-green underline underline-offset-4 hover:text-po-hi"
            onClick={() => setUnavailable(false)}
          >
            Retry
          </Button>
        </Panel>
      )}
      {admittedHosts
        .filter((host) => filter === 'All locations' || host.name === filter)
        .map((host) => {
          const waiting = reconnecting && host.name === 'Travel Mac';
          return (
            <Panel key={host.name} className="grid gap-3 p-4">
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="font-semibold text-po-hi">{host.name}</h2>
                <Badge tone={waiting ? 'yellow' : 'green'}>{waiting ? 'Reconnecting' : 'Connected'}</Badge>
              </div>
              {waiting && (
                <Button
                  variant="outline"
                  className="min-h-11 justify-self-start"
                  onClick={() => setReconnecting(false)}
                >
                  Reconnect now
                </Button>
              )}
              {host.sessions.length === 0 ? (
                <p>No sessions on this host yet.</p>
              ) : (
                host.sessions.map((name) => (
                  <Button
                    key={name}
                    disabled={waiting}
                    className="min-h-11 justify-start"
                    variant="outline"
                    onClick={() => setOpened(host.name + ' / ' + name)}
                  >
                    {name}
                  </Button>
                ))
              )}
            </Panel>
          );
        })}
    </>
  );
}
export const HostFilterHomeOnly = { render: () => candidate(<HomeInventory initial="connected" />, false) };
export const HostFilterHomeOnlyDark = { render: () => candidate(<HomeInventory initial="connected" />, true) };
export const HostInventoryUnavailable = { render: () => candidate(<HomeInventory initial="error" />, false) };
export const HostInventoryUnavailableDark = { render: () => candidate(<HomeInventory initial="error" />, true) };
export const HostReconnectingPreservesFilter = {
  render: () => candidate(<HomeInventory initial="reconnecting" />, false),
};
export const HostReconnectingPreservesFilterDark = {
  render: () => candidate(<HomeInventory initial="reconnecting" />, true),
};
export const EmptyAdmittedHostConnected = { render: () => candidate(<HomeInventory initial="empty" />, false) };
export const EmptyAdmittedHostConnectedDark = { render: () => candidate(<HomeInventory initial="empty" />, true) };

function CachedHome({ scheme, recovery = false }: { scheme: 'light' | 'dark'; recovery?: boolean }) {
  const [moved, setMoved] = useState(false);
  const [discarded, setDiscarded] = useState(false);
  const [details, setDetails] = useState(true);
  return (
    <div style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-base text-po-text">
      <main className="mx-auto flex max-w-xl flex-col gap-4">
        <h1 className="text-2xl font-semibold">Home</h1>
        <p className="text-po-dim">
          All computers · {recovery ? 'Mac Studio connected' : 'Reconnecting · Saved 18 hours ago'}
        </p>
        <section className="space-y-3 rounded-xl border border-po-border bg-po-panel p-4">
          <h2 className="text-lg font-semibold">3 decisions in 2 sessions</h2>
          <p>Mac Studio · Build · 2 decisions</p>
          <p>Build Box · Review · 1 decision</p>
          <p>1 prompt queued on this device</p>
          {!recovery && (
            <>
              <Button
                className="min-h-11"
                variant="outline"
                aria-expanded={details}
                onClick={() => setDetails(!details)}
              >
                Saved summary
              </Button>
              {details && (
                <p>
                  Only the latest summary is available offline (up to 64 KB). It expires after 24 hours. Reconnect to
                  review decisions.
                </p>
              )}
            </>
          )}
        </section>
        {recovery && (
          <section className="space-y-3 rounded-xl border border-po-border bg-po-panel p-4">
            <h2 className="text-lg font-semibold">Recovered drafts</h2>
            {!discarded && (
              <div className="space-y-2">
                <p>Ownership not verified. Draft hidden.</p>
                <Button className="min-h-11" disabled variant="outline">
                  Copy
                </Button>{' '}
                <Button className="min-h-11" variant="ghost" onClick={() => setDiscarded(true)}>
                  Discard
                </Button>
              </div>
            )}
            <p className="font-semibold">Mac Studio · Build · Verified</p>
            <p>Review the release notes.</p>
            {moved ? (
              <p role="status">Moved to the Build composer. Nothing sent.</p>
            ) : (
              <Button className="min-h-11" onClick={() => setMoved(true)}>
                Move to Build composer
              </Button>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
export const ColdCache24h64Kb = { name: 'Cold cache light', render: () => <CachedHome scheme="light" /> };
export const ColdCache24h64KbDark = { name: 'Cold cache dark', render: () => <CachedHome scheme="dark" /> };
export const RecoveredDraftsPrivacyGated = { render: () => <CachedHome recovery scheme="light" /> };
export const RecoveredDraftsPrivacyGatedDark = { render: () => <CachedHome recovery scheme="dark" /> };

type OperationalState =
  | 'shared'
  | 'healthy'
  | 'offline'
  | 'partial'
  | 'denied'
  | 'conflict'
  | 'escalated'
  | 'recovering';
function OperationalHome({
  state = 'shared',
  dark = false,
  large = false,
}: {
  state?: OperationalState;
  dark?: boolean;
  large?: boolean;
}) {
  const [details, setDetails] = useState(false);
  const [notice, setNotice] = useState('');
  const [review, setReview] = useState(false);
  const unavailable = state === 'offline' || state === 'denied';
  const healthy = state === 'healthy';
  const decision = !healthy && state !== 'recovering';
  const late = state === 'escalated';
  const stale = state === 'conflict' && !notice;
  const scheme = dark ? 'dark' : 'light';

  return (
    <div style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-po-text">
      <main className="mx-auto flex max-w-xl flex-col gap-3" style={{ fontSize: large ? 22 : 16 }}>
        <h1 className="text-2xl font-semibold">Home</h1>
        {unavailable ? (
          <p>
            {state === 'offline'
              ? 'Offline · Coverage unavailable. Reconnect to check your work.'
              : 'Permission denied · Ask the computer owner for access.'}
          </p>
        ) : (
          <>
            <h2 className="font-semibold">
              {healthy
                ? '8 completed · 0 blocked · 0 need you · 0 objectives at risk'
                : '8 completed · 1 blocked · ' + (decision ? '1 needs you' : '0 need you') + ' · 1 objective at risk'}
            </h2>
            <p className="text-po-dim">
              {state === 'partial'
                ? 'Partial coverage · 2 of 3 sources checked. Workflows unavailable.'
                : 'Mac Studio · 3 of 3 sources checked at 09:45'}
            </p>
            {decision && (
              <section className="space-y-2 rounded-xl border border-po-border bg-po-panel p-4">
                <h2 className="font-semibold">Needs you · Publish release notes?</h2>
                <p>Review the public draft before Polo posts it.</p>
                {review && <p>“Version 2 adds offline reading.” · Public changelog</p>}
                {stale ? (
                  <>
                    <p>This decision changed. Nothing was sent.</p>
                    <Button className="min-h-11" onClick={() => setNotice('Updated draft loaded. Review it again.')}>
                      Refresh
                    </Button>
                  </>
                ) : (
                  <Button className="min-h-11" onClick={() => setReview(!review)}>
                    {review ? 'Hide draft' : 'Review draft'}
                  </Button>
                )}
                {notice && <p>{notice}</p>}
              </section>
            )}
            {!healthy && (
              <section className="space-y-2 rounded-xl border border-po-border bg-po-panel p-4">
                <h2 className="font-semibold">{late ? 'Escalated · Build overdue' : 'Recovering · Build paused'}</h2>
                <p>Registry timeout blocks 3 sessions.</p>
                <p className="text-po-dim">Polo · 18 min blocked · Last attempt 09:42</p>
                <p className="text-po-dim">
                  {late ? 'Retry limit reached · Owner notified' : 'Automatic retry at 09:47'}
                </p>
                {details && <p>Build, Test and Package share one registry connection. No files were published.</p>}
                <Button className="min-h-11" variant="outline" onClick={() => setDetails(!details)}>
                  {details ? 'Hide details' : 'Details'}
                </Button>
              </section>
            )}
            <h2 className="font-semibold">Team health</h2>
            <p>{healthy ? 'Release on track' : 'Release at risk · Build due at ' + (late ? '09:40' : '10:00')}</p>
            <h2 className="font-semibold">Today</h2>
            <p className="text-po-dim">09:38 · Polo finished the release checklist</p>
          </>
        )}
      </main>
    </div>
  );
}
export const OperationsShared = { render: () => <OperationalHome state="shared" /> };
export const OperationsHealthy = { render: () => <OperationalHome state="healthy" /> };
export const OperationsOffline = { render: () => <OperationalHome state="offline" /> };
export const OperationsPartial = { render: () => <OperationalHome state="partial" /> };
export const OperationsDenied = { render: () => <OperationalHome state="denied" /> };
export const OperationsConflict = { render: () => <OperationalHome state="conflict" /> };
export const OperationsEscalated = { render: () => <OperationalHome state="escalated" /> };
export const OperationsRecovering = { render: () => <OperationalHome state="recovering" /> };
export const OperationsDark = { render: () => <OperationalHome dark /> };
export const OperationsLargeText = { render: () => <OperationalHome large /> };
