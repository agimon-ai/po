import type { WebTemplateRailSession, WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  AlertIcon,
  ArrowRightIcon,
  Avatar,
  AvatarFallback,
  AvatarImage,
  BranchIcon,
  Button,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  FolderIcon,
  GearIcon,
  Kbd,
  KebabIcon,
  LanguagesIcon,
  LightbulbIcon,
  LoaderIcon,
  LockIcon,
  MessageIcon,
  PaletteIcon,
  PlayCircleIcon,
  PlusIcon,
  SendIcon,
  ShieldIcon,
  SparklesIcon,
  StatusBadge,
  TaskIcon,
  UserIcon,
  UsersIcon,
  WorkflowIcon,
  WrenchIcon,
} from '@agimon-ai/po-web-components';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentType, ReactNode } from 'react';

/**
 * Design target for the Elegant dashboard: the reference's visual treatment in
 * Po Bloom, kept conversation-first. Sessions and activity stay drawers at every
 * width and the session controls stay collapsed. Presentation is prototyped
 * here, on the template's real rail data, before any runtime component changes.
 */

type Scheme = 'light' | 'dark';
type State = 'settled' | 'empty' | 'running' | 'error' | 'long';
type Drawer = 'none' | 'sessions' | 'activity';
type Icon = ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;

// The brand mark is served as /favicon.svg at runtime; the story renderer has
// no public directory, so the same artwork is inlined to keep the target honest.
const PO_MARK = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="80" fill="#1d704c"/><g stroke="#14271d" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"><circle cx="140" cy="158" r="58" fill="#14271d"/><circle cx="372" cy="158" r="58" fill="#14271d"/><path d="M256 130c-95 0-164 57-164 151 0 91 67 155 164 155s164-64 164-155c0-94-69-151-164-151Z" fill="#f5f3e9"/><ellipse cx="188" cy="268" rx="39" ry="49" transform="rotate(22 188 268)" fill="#14271d" stroke="none"/><ellipse cx="324" cy="268" rx="39" ry="49" transform="rotate(-22 324 268)" fill="#14271d" stroke="none"/><path d="M177 267h22c-1 14-21 14-22 0m136 0h22c-1 14-21 14-22 0" fill="#f5f3e9" stroke="none"/><circle cx="188" cy="272" r="4" fill="#14271d" stroke="none"/><circle cx="324" cy="272" r="4" fill="#14271d" stroke="none"/><path d="M240 313q16-11 32 0l-16 15Z" fill="#14271d" stroke-width="8"/><path d="M256 328v13m-20 1q23 20 47-5" fill="none" stroke-width="9"/></g></svg>',
)}`;

function railWorkspaces(state: State): readonly WebTemplateRailWorkspace[] {
  if (state === 'empty') return [];
  const workspaces = templateRailStub().rail.workspaces;
  if (state === 'running') return workspaces;
  return workspaces.map((workspace) => ({
    ...workspace,
    ...(state === 'long' && workspace.id === 'po'
      ? {
          name: 'po-studio-monorepo-with-a-long-name',
          root: '/Users/dev/workspace/clients/agimon/po-studio-monorepo-with-a-long-name',
        }
      : {}),
    sessions: workspace.sessions.map((session) =>
      session.active
        ? {
            ...session,
            name: state === 'long' ? 'Redesign the session rail so long names wrap calmly' : session.name,
            status: state === 'error' ? 'failed · the tool call errored' : 'done · waiting for you',
            awaitingInput: state !== 'error',
          }
        : session,
    ),
  }));
}

/* ── Session rail ─────────────────────────────────────────────────────────── */

function ProfileAvatar({ profile, size = 'size-7' }: { profile?: WebTemplateRailSession['profile']; size?: string }) {
  return (
    <Avatar className={`${size} shrink-0 rounded-full`}>
      {/* The stub's avatar is a transparent pixel, so the target shows the initials fallback. */}
      {profile?.avatarUrl && !profile.avatarUrl.startsWith('data:') ? (
        <AvatarImage src={profile.avatarUrl} alt="" />
      ) : null}
      <AvatarFallback className="bg-po-tint-green text-2xs font-semibold text-po-green">
        {profile?.initials ?? 'PO'}
      </AvatarFallback>
    </Avatar>
  );
}

function SessionTile({ session }: { session: WebTemplateRailSession }) {
  const failed = session.status.startsWith('failed');
  const running = session.status.startsWith('running');
  return (
    <button
      type="button"
      className={`flex w-full flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
        session.active ? 'border-po-edge-green bg-po-tint-green' : 'border-transparent hover:bg-po-panel'
      } ${session.nested ? 'ml-5 w-[calc(100%-1.25rem)]' : ''}`}
    >
      <span className="flex items-start gap-2.5">
        <ProfileAvatar profile={session.profile} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-start gap-2">
            <span className="min-w-0 flex-1 text-base font-semibold break-words text-po-hi">{session.name}</span>
            <span className="grid size-5 shrink-0 place-items-center rounded-full bg-po-panel text-2xs text-po-dim">
              {session.ordinal}
            </span>
          </span>
          <span
            className={`flex items-center gap-1.5 text-sm ${
              failed ? 'text-po-red' : running ? 'text-po-yellow' : 'text-po-dim'
            }`}
          >
            {running ? <LoaderIcon aria-hidden className="size-3 animate-spin" /> : null}
            {failed ? <AlertIcon aria-hidden className="size-3" /> : null}
            <span className="truncate">{session.status}</span>
          </span>
        </span>
      </span>
      {session.git ? (
        <span className="flex items-center gap-1.5 pl-9.5 text-sm text-po-dim">
          <BranchIcon aria-hidden className="size-3" />
          <span className="truncate font-mono">{session.git.branch}</span>
          {session.git.dirty ? <span className="text-po-yellow">modified</span> : null}
          {session.provenance ? <span className="ml-auto truncate">{session.provenance}</span> : null}
        </span>
      ) : null}
    </button>
  );
}

function WorkspaceGroup({ workspace }: { workspace: WebTemplateRailWorkspace }) {
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-start gap-2.5 px-2 py-1">
        <FolderIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-dim" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-base font-semibold text-po-hi">{workspace.name}</span>
          <span className="truncate font-mono text-sm text-po-dim">{workspace.root}</span>
        </span>
        <Button variant="ghost" size="icon" aria-label="New session" className="text-po-faint hover:text-po-hi">
          <PlusIcon className="size-3.5" />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Workspace actions" className="text-po-faint hover:text-po-hi">
          <KebabIcon className="size-3.5" />
        </Button>
      </div>
      {workspace.sessions.map((session) => (
        <SessionTile key={session.id} session={session} />
      ))}
    </section>
  );
}

function SessionRail({ state, onClose }: { state: State; onClose?: boolean }) {
  const workspaces = railWorkspaces(state);
  return (
    <div className="flex h-full flex-col bg-po-rail">
      <div className="flex items-center justify-between gap-2 px-5 pt-4 pb-3">
        <span className="flex items-center gap-2.5" aria-label="Po">
          <img src={PO_MARK} alt="" aria-hidden className="size-8 rounded-lg" />
          <span aria-hidden className="font-sans text-2xl font-semibold text-po-hi">
            Po
          </span>
        </span>
        <span className="flex items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5 rounded-md bg-po-panel text-base font-medium text-po-text"
          >
            <ShieldIcon className="size-3.5" />
            Remote access
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label="Language: English"
            className="rounded-md bg-po-panel text-po-dim"
          >
            <LanguagesIcon className="size-4" />
          </Button>
          {onClose ? (
            <Button variant="ghost" size="icon" aria-label="Hide sessions" className="text-po-dim">
              <CloseIcon className="size-3.5" />
            </Button>
          ) : null}
        </span>
      </div>
      <div className="flex items-center justify-between px-5 pt-3 pb-2">
        <h2 className="font-sans text-lg font-semibold text-po-hi">Workspaces</h2>
        <Button variant="ghost" size="icon" aria-label="Add workspace" className="text-po-faint hover:text-po-hi">
          <PlusIcon className="size-3.5" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 pb-3">
        {workspaces.map((workspace) => (
          <WorkspaceGroup key={workspace.id} workspace={workspace} />
        ))}
        {workspaces.length === 0 ? (
          <div className="flex flex-col gap-3 rounded-lg border border-dashed border-po-border px-4 py-5">
            <p className="text-sm text-po-dim">Add a folder when you want Po to work on its files.</p>
            <Button variant="outline" size="md" className="justify-start gap-2 bg-po-panel">
              <PlusIcon className="size-3.5" />
              Add workspace
            </Button>
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-po-border-soft px-3 py-3">
        <Button variant="ghost" size="md" className="justify-start gap-2.5 px-2 text-po-text">
          <GearIcon className="size-4 text-po-dim" />
          Settings
        </Button>
        <span className="px-2 text-sm text-po-dim max-sm:hidden">
          <Kbd className="bg-po-panel">ctrl+k</Kbd> commands · <Kbd className="bg-po-panel">ctrl+t</Kbd> new session
        </span>
      </div>
    </div>
  );
}

/* ── Conversation ─────────────────────────────────────────────────────────── */

function Header({ state }: { state: State }) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-po-border-soft px-5">
      <Button variant="ghost" size="icon-md" aria-label="Show sessions" className="text-po-dim">
        <FolderIcon className="size-4" />
      </Button>
      <span className="min-w-0 truncate font-sans text-lg font-semibold text-po-hi first-letter:uppercase">
        {state === 'empty'
          ? 'Untitled'
          : state === 'long'
            ? 'Redesign the session rail so long names wrap calmly'
            : 'rail redesign'}
      </span>
      {state === 'empty' ? null : (
        <span className="flex items-center gap-1.5 rounded-md bg-po-tint-green px-2.5 py-1 text-sm font-semibold text-po-green max-sm:hidden">
          <MessageIcon aria-hidden className="size-3.5" />
          Conversation
        </span>
      )}
      <span className="flex-1" />
      {state === 'empty' ? null : (
        <Button variant="ghost" size="md" className="gap-2 text-po-text max-sm:hidden">
          <LockIcon className="size-4" />
          Lock agent
        </Button>
      )}
      <Button variant="ghost" size="icon-md" aria-label="Show activity" className="text-po-dim">
        <ActivityIcon className="size-4" />
      </Button>
    </header>
  );
}

function Notice({ tone = 'ok', children }: { tone?: 'ok' | 'error'; children: ReactNode }) {
  return (
    <p className={`flex items-center gap-2.5 text-sm ${tone === 'error' ? 'text-po-red' : 'text-po-dim'}`}>
      <span
        className={`grid size-5 place-items-center rounded-full ${
          tone === 'error' ? 'bg-po-tint-red' : 'bg-po-green text-po-on-selected'
        }`}
      >
        {tone === 'error' ? (
          <AlertIcon aria-hidden className="size-3.5" />
        ) : (
          <CheckIcon aria-hidden className="size-3" />
        )}
      </span>
      {children}
    </p>
  );
}

function Settled({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 pl-12 text-sm text-po-dim" role="separator">
      <span className="h-px flex-1 bg-po-border-soft" />
      {label}
      <span className="h-px flex-1 bg-po-border-soft" />
    </div>
  );
}

function UserMessage({ time, children }: { time?: string; children: ReactNode }) {
  return (
    <div className="flex flex-row-reverse items-start gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-full border border-po-border bg-po-panel text-po-dim">
        <UserIcon aria-hidden className="size-4" />
      </span>
      <div className="flex min-w-0 max-w-4/5 items-start gap-4 rounded-lg bg-po-rail px-4 py-2.5">
        <p className="min-w-0 flex-1 text-lg leading-relaxed break-words text-po-text">{children}</p>
        {time ? <time className="shrink-0 pt-0.5 text-sm text-po-dim">{time}</time> : null}
      </div>
    </div>
  );
}

function AgentMessage({ time, children }: { time?: string; children: ReactNode }) {
  const profile = templateRailStub().rail.workspaces[0]?.sessions[0]?.profile;
  return (
    <div className="flex items-start gap-3">
      <ProfileAvatar profile={profile} size="size-9" />
      <div className="flex min-w-0 flex-1 items-start gap-4 px-1 pt-1.5">
        <div className="min-w-0 flex-1 text-lg leading-relaxed break-words text-po-text">{children}</div>
        {time ? <time className="shrink-0 pt-0.5 text-sm text-po-dim">{time}</time> : null}
      </div>
    </div>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="rounded-sm bg-po-tint-green px-1.5 py-0.5 font-mono text-lg text-po-green">{children}</code>;
}

const AGENTS = [
  ['agiflow-dispatcher', 'Selects and launches Agiflow workflows for one loop pass without waiting'],
  ['po-developer', 'Implements a focused repository change and verifies it with the native checks'],
  ['po-reviewer', 'Reviews a scoped code change for evidence-backed defects'],
  ['po-tester', 'Designs and runs focused tests, then reports concrete verification'],
] as const;

function ToolCard({
  title,
  detail,
  outcome,
  open = false,
  children,
}: {
  title: string;
  detail: string;
  outcome: 'completed' | 'running' | 'failed';
  open?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="ml-12 overflow-hidden rounded-lg border border-po-border-soft bg-po-panel max-sm:ml-0">
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-po-rail text-po-dim max-sm:hidden">
          <WrenchIcon aria-hidden className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm text-po-dim">Tool call</span>
          <span className="truncate text-base">
            <span className="font-semibold text-po-hi">{title}</span> <span className="text-po-dim">{detail}</span>
          </span>
        </span>
        {outcome === 'completed' ? (
          <StatusBadge tone="ok" size="md" className="gap-1 text-sm font-semibold">
            <CheckIcon aria-hidden className="size-3" />
            Completed
          </StatusBadge>
        ) : outcome === 'running' ? (
          <StatusBadge tone="running" size="md" className="gap-1 text-sm font-semibold">
            <LoaderIcon aria-hidden className="size-3 animate-spin" />
            Running
          </StatusBadge>
        ) : (
          <StatusBadge tone="error" size="md" className="gap-1 text-sm font-semibold">
            <AlertIcon aria-hidden className="size-3" />
            Failed
          </StatusBadge>
        )}
        <Button variant="ghost" size="icon" aria-label={open ? 'Collapse' : 'Expand'} className="text-po-dim">
          {open ? <ChevronUpIcon className="size-4" /> : <ChevronDownIcon className="size-4" />}
        </Button>
      </div>
      {open ? <div className="border-t border-po-border-soft bg-po-bg/40 px-4 py-3">{children}</div> : null}
    </div>
  );
}

function SubagentRows({ state }: { state: State }) {
  return (
    <div className="flex flex-col">
      {AGENTS.map(([name, description], index) => (
        <div key={name} className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-po-rail">
          <span className="shrink-0 font-sans text-base font-semibold text-po-hi">{name}</span>
          <span className="min-w-0 flex-1 truncate text-sm text-po-dim">{description}</span>
          {state === 'error' && index === 2 ? (
            <StatusBadge tone="error" size="md">
              Not found
            </StatusBadge>
          ) : state === 'running' && index === 1 ? (
            <StatusBadge tone="running" size="md">
              Working
            </StatusBadge>
          ) : (
            <StatusBadge size="md">plugin</StatusBadge>
          )}
        </div>
      ))}
      <div className="mt-2 flex items-center gap-4 border-t border-po-border-soft px-2 pt-2.5 text-sm">
        <span className="flex items-center gap-1.5 text-po-dim">
          <ChevronDownIcon aria-hidden className="size-3.5" />4 agents
        </span>
        <Button variant="link" size="sm" className="h-auto gap-1 px-0 text-base font-medium text-po-green">
          Open subagents
          <ArrowRightIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

function Transcript({ state }: { state: State }) {
  if (state === 'empty') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <img src={PO_MARK} alt="" aria-hidden className="size-12 rounded-xl" />
        <h2 className="font-sans text-2xl font-semibold text-po-hi">No session yet</h2>
        <p className="max-w-sm text-sm text-po-dim">Start a session to work with Po. No workspace needed.</p>
      </div>
    );
  }
  const longText =
    'Walk the whole session rail and tell me where long workspace names, deep paths, nested worktree sessions, and pending setups would overflow on a narrow window. I want calm wrapping rather than truncation for the session name, and the path should stay on one line with the end visible because that is the part people recognise.';
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-5 *:shrink-0">
      {state === 'running' ? null : <Notice>The agent finished its work and is waiting for you.</Notice>}
      <UserMessage time="10:22">{state === 'long' ? longText : 'run sub agent for me'}</UserMessage>
      <ToolCard
        title="subagent"
        detail="agents"
        outcome={state === 'running' ? 'running' : state === 'error' ? 'failed' : 'completed'}
        open
      >
        <SubagentRows state={state} />
      </ToolCard>
      {state === 'error' ? (
        <Notice tone="error">
          po-reviewer is not installed in this workspace. Add it from Settings, then try again.
        </Notice>
      ) : null}
      {state === 'running' ? (
        <AgentMessage>
          <span className="flex items-center gap-2 text-po-dim">
            <LoaderIcon aria-hidden className="size-4 animate-spin text-po-yellow" />
            Working with <Code>po-developer</Code> on the rail layout…
          </span>
        </AgentMessage>
      ) : (
        <>
          <AgentMessage time="10:23">
            What would you like the subagent to do? Available agents: <Code>po-developer</Code> (implement),{' '}
            <Code>po-reviewer</Code> (review), <Code>po-tester</Code> (tests), and <Code>agiflow-dispatcher</Code>{' '}
            (workflow dispatch).
          </AgentMessage>
          <Settled label="Agent settled · 1 tool" />
          <UserMessage time="10:24">looking good mate</UserMessage>
          <ToolCard title="subagent" detail="· 2 calls" outcome="completed" />
        </>
      )}
    </div>
  );
}

function Composer({ state }: { state: State }) {
  const running = state === 'running';
  return (
    <div className="px-6 pb-3">
      <div className="flex flex-col gap-3 rounded-xl border border-po-border-soft bg-po-panel px-4 pt-3.5 pb-3 shadow-sm">
        <p className="text-lg leading-relaxed text-po-text">
          {state === 'empty'
            ? 'Waiting for a session…'
            : running
              ? 'Interrupt the run and respond…'
              : 'Ask anything · / for commands · $ for skills · @ for files…'}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon-md" aria-label="Add to this message" className="text-po-dim">
            <PlusIcon className="size-4" />
          </Button>
          <span className="flex-1" />
          <span className="text-sm text-po-dim max-md:hidden">
            {running ? 'Enter steers the run · esc aborts' : 'Enter sends · shift+enter for a new line'}
          </span>
          {running ? (
            <>
              <Button variant="danger-outline" size="lg" className="rounded-md">
                Abort
              </Button>
              <Button variant="outline" size="lg" className="rounded-md bg-po-panel">
                Queue
              </Button>
            </>
          ) : null}
          <Button
            variant="primary"
            size="lg"
            disabled={state === 'empty'}
            className="gap-2 rounded-md px-4 text-base font-semibold"
          >
            <SendIcon className="size-4" />
            {running ? 'Steer' : 'Send'}
          </Button>
        </div>
      </div>
    </div>
  );
}

function SelectionBar() {
  const chip = 'h-8 gap-1.5 rounded-md bg-po-panel px-3 text-base font-medium';
  return (
    <div className="flex items-center gap-2 overflow-x-auto px-6 pb-4">
      <Button
        variant="ghost"
        size="md"
        className="h-8 gap-1.5 rounded-md bg-po-tint-green px-3 text-base font-semibold text-po-green"
      >
        Copilot
        <ChevronDownIcon className="size-3" />
      </Button>
      <Button variant="outline" size="md" className={chip}>
        ponytail
        <ChevronDownIcon className="size-3 text-po-faint" />
      </Button>
      <Button variant="outline" size="md" className={`${chip} max-md:hidden`}>
        development, testing
        <ChevronDownIcon className="size-3 text-po-faint" />
      </Button>
      <Button variant="outline" size="md" className={`${chip} max-md:hidden`}>
        Modes
        <ChevronDownIcon className="size-3 text-po-faint" />
      </Button>
      <span className="min-w-0 flex-1" />
      <Button variant="outline" size="md" className={chip}>
        <span className="font-mono text-po-hi">gpt-6.1-sol</span>
        <span className="text-po-yellow max-sm:hidden">medium</span>
        <ChevronDownIcon className="size-3 text-po-faint" />
      </Button>
      <span className="shrink-0 text-sm text-po-dim max-sm:hidden">ctx 3%</span>
      <span className="shrink-0 text-sm text-po-dim">$0.04</span>
    </div>
  );
}

/* ── Activity ─────────────────────────────────────────────────────────────── */

interface GroupMock {
  name: string;
  icon: Icon;
  keys?: string;
  /** A launcher such as Style system has no status, so no summary line. */
  summary?: string;
  launch?: string;
  /** Only groups that own a panel open from the heading. */
  opens: boolean;
  extra?: ReactNode;
}

function groups(state: State): readonly GroupMock[] {
  const running = state === 'running';
  return [
    {
      name: 'Agents',
      icon: UsersIcon,
      keys: 'a r',
      summary: running ? '1 working' : 'Idle',
      launch: 'Launch an agent',
      opens: true,
    },
    { name: 'Runners', icon: PlayCircleIcon, keys: 'r l', summary: 'Idle', launch: 'Launch a runner', opens: true },
    { name: 'Style system', icon: PaletteIcon, opens: true },
    {
      name: 'Git',
      icon: BranchIcon,
      keys: 'g w',
      summary: 'Idle',
      launch: 'Create a worktree',
      opens: true,
      extra: (
        <span className="flex items-center gap-2 text-sm">
          <span className="font-mono font-semibold text-po-hi">main</span>
          <span className="flex-1" />
          <span className="text-po-green">+12</span>
          <span className="text-po-red">-3</span>
        </span>
      ),
    },
    { name: 'Workflows', icon: WorkflowIcon, keys: 'w r', summary: 'Idle', launch: 'Launch a workflow', opens: false },
    {
      name: 'Tasks',
      icon: TaskIcon,
      keys: 't l',
      summary: running ? '2 open · 1 in progress' : 'No open tasks',
      opens: false,
    },
  ];
}

function ActivityCard({ group, running }: { group: GroupMock; running: boolean }) {
  const GroupIcon = group.icon;
  const busy = running && group.summary !== 'Idle' && group.name === 'Agents';
  return (
    <div className="flex gap-3 rounded-lg border border-po-border-soft bg-po-panel px-4 py-3.5">
      <GroupIcon aria-hidden className={`mt-0.5 size-5 shrink-0 ${busy ? 'text-po-yellow' : 'text-po-dim'}`} />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="flex items-center gap-2">
          <span className="flex-1 text-base font-semibold text-po-hi">{group.name}</span>
          {group.keys ? <Kbd className="bg-po-bg">{group.keys}</Kbd> : null}
          {group.opens ? <ChevronRightIcon aria-hidden className="size-4 text-po-faint" /> : null}
        </span>
        {group.extra}
        {group.summary || group.launch ? (
          <span className="flex items-center gap-4 text-sm">
            <span className={busy ? 'text-po-yellow' : 'text-po-dim'}>{group.summary}</span>
            {group.launch ? (
              <Button variant="link" size="sm" className="h-auto gap-1 px-0 text-base font-medium text-po-green">
                {group.launch}
                <ArrowRightIcon className="size-3.5" />
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function PromoPanel() {
  return (
    <div className="relative overflow-hidden rounded-lg border border-po-border-soft bg-po-panel px-4 pt-3.5 pb-16">
      <span className="flex items-start gap-3">
        <SparklesIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-po-green" />
        <span className="flex flex-col gap-1">
          <span className="font-sans text-base font-semibold text-po-hi">A more capable you</span>
          <span className="text-base text-po-text">Agents, tools, and your codebase. All in one place.</span>
        </span>
      </span>
      {/* Decorative hills drawn with theme tokens only. */}
      <svg
        aria-hidden
        viewBox="0 0 320 80"
        preserveAspectRatio="none"
        className="absolute inset-x-0 bottom-0 h-16 w-full"
      >
        <path d="M0 50 C60 30 110 70 170 46 S280 18 320 34 V80 H0Z" className="fill-po-tint-green" />
        <path d="M0 64 C70 46 120 78 190 58 S290 44 320 52 V80 H0Z" className="fill-po-edge-green opacity-40" />
        <path d="M0 74 C80 62 150 82 220 70 S300 64 320 68 V80 H0Z" className="fill-po-green opacity-20" />
      </svg>
    </div>
  );
}

function ActivityRail({ state, onClose }: { state: State; onClose?: boolean }) {
  const running = state === 'running';
  return (
    <aside className="flex h-full flex-col bg-po-rail">
      <div className="flex h-14 shrink-0 items-end gap-6 border-b border-po-border-soft px-5">
        <span className="border-b-2 border-po-green pb-3 text-base font-semibold text-po-hi">Activity</span>
        <span className="pb-3.5 text-base font-medium text-po-text">Context</span>
        <span className="flex-1" />
        {onClose ? (
          <Button variant="ghost" size="icon" aria-label="Hide activity" className="mb-3 text-po-dim">
            <CloseIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
        {running ? (
          <p className="flex items-center gap-2 rounded-lg bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow">
            <LoaderIcon aria-hidden className="size-3.5 animate-spin" />
            Background work is running
          </p>
        ) : null}
        {state === 'empty' ? (
          <div className="flex flex-col gap-1 rounded-lg border border-dashed border-po-border px-4 py-5">
            <span className="text-base font-semibold text-po-hi">Nothing supervised yet</span>
            <span className="text-sm text-po-dim">A package's group appears here once its extension reports in.</span>
          </div>
        ) : (
          groups(state).map((group) => <ActivityCard key={group.name} group={group} running={running} />)
        )}
        <PromoPanel />
      </div>
      <p className="flex gap-2 border-t border-po-border-soft px-5 py-3 text-sm leading-relaxed text-po-dim">
        <LightbulbIcon aria-hidden className="size-3.5 shrink-0" />
        Each group is rendered by the package that owns it. The session's summary line stands in until that package
        publishes per-run detail.
      </p>
    </aside>
  );
}

/* ── Frame ────────────────────────────────────────────────────────────────── */

function Dashboard({
  scheme = 'light',
  state = 'settled',
  drawer = 'none',
  controlsOpen = false,
}: {
  scheme?: Scheme;
  state?: State;
  drawer?: Drawer;
  controlsOpen?: boolean;
}) {
  return (
    <div
      style={storyTheme(scheme)}
      className="relative flex h-screen w-screen flex-col overflow-hidden bg-po-bg font-sans text-po-text"
    >
      <Header state={state} />
      <main className="mx-auto flex min-h-0 w-full max-w-[960px] flex-1 flex-col px-2 sm:px-6">
        <Transcript state={state} />
        <Composer state={state} />
        {state === 'empty' ? null : (
          <details open={controlsOpen} className="shrink-0 px-6 pb-3 text-sm text-po-dim">
            <summary className="w-fit cursor-pointer rounded-sm px-1 py-1 text-base font-medium text-po-text">
              Session controls
            </summary>
            <div className="-mx-6 pt-2">
              <SelectionBar />
            </div>
          </details>
        )}
      </main>
      {drawer === 'none' ? null : (
        <>
          <div className="absolute inset-0 bg-po-deep/60" />
          <div
            className={`absolute inset-y-0 w-[min(340px,88vw)] shadow-xl ${
              drawer === 'sessions' ? 'left-0' : 'right-0'
            }`}
          >
            {drawer === 'sessions' ? <SessionRail state={state} onClose /> : <ActivityRail state={state} onClose />}
          </div>
        </>
      )}
    </div>
  );
}

const meta = { title: 'Templates/Elegant/Dashboard design', component: Dashboard, tags: ['style-system', 'mockup'] };
export default meta;

/** The reference's treatment in a single calm column: a finished subagent run waiting for the next message. */
export const Playground = { render: () => <Dashboard /> };

export const Dark = { render: () => <Dashboard scheme="dark" /> };

/** No sessions yet: arrival works without a workspace. */
export const Empty = { render: () => <Dashboard state="empty" /> };

/** A run in progress: Steer replaces Send, Abort and Queue appear. */
export const Running = { render: () => <Dashboard state="running" /> };

/** A failed tool call: red is reserved for the failure itself. */
export const Failed = { render: () => <Dashboard state="error" /> };

/** Long names, paths, and messages. */
export const LongContent = { render: () => <Dashboard state="long" /> };

/** Session controls expanded under the composer. */
export const ControlsOpen = { render: () => <Dashboard controlsOpen /> };

/** Sessions open from the header at every width. */
export const SessionsDrawer = { render: () => <Dashboard drawer="sessions" /> };

/** Activity opens from the header at every width. */
export const ActivityDrawer = { render: () => <Dashboard drawer="activity" /> };
