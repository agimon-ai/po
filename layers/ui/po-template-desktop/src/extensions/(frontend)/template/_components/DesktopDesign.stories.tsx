import { PO_REGIONS, type WebTemplateRailSession } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  ActivityIcon,
  AlertIcon,
  AppWindowIcon,
  Avatar,
  AvatarFallback,
  BranchIcon,
  Button,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FileIcon,
  FolderIcon,
  GearIcon,
  HelpIcon,
  LanguagesIcon,
  LoaderIcon,
  MessageIcon,
  PlayCircleIcon,
  PlusIcon,
  PuzzleIcon,
  SearchIcon,
  SendIcon,
  ShieldIcon,
  ShrinkIcon,
  SlidersIcon,
  TaskIcon,
  UsersIcon,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentType, CSSProperties, ReactNode } from 'react';

/**
 * Design target for the Desktop template: a modern, calm desktop. A soft wallpaper from the
 * theme's own tones, frosted windows tiled in a fluid grid that fills whatever space is left,
 * a floating bar with the Po button at the bottom left, and Activity as widgets the person
 * chooses. Clean by default: nothing is open until you open it. Pure composition on the shared
 * rail fixture; no runtime state.
 */

type Scheme = 'light' | 'dark';
type Icon = ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
/** Percent of the desktop: left, top, width, height. Gutters come from padding, so they stay even. */
type Rect = readonly [number, number, number, number];

/** A session window's tabs: the conversation, declared plugin tabs, and temporary ones plugins open. */
interface Tab {
  label: string;
  temporary?: boolean;
}

interface Win {
  id: string;
  title: string;
  subtitle?: string;
  settings?: boolean;
  focused?: boolean;
  maximized?: boolean;
  minimized?: boolean;
  tabs?: readonly Tab[];
  activeTab?: number;
  /** Set once the person moves or resizes it; until then it sits at its default slot. */
  rect?: Rect;
  /** A temporary tab opened in its own window. */
  file?: boolean;
  /** The session window this one stacks on, in the same place. */
  stackOn?: string;
  /** Its active tab is a file canvas that gives up the composer: the rail's Conversation face, a cue, or a sheet. */
  aside?: boolean;
}

// ponytail: the dashboard's shared storyTheme() asks for 'po-one-dark', which is not shipped, so its dark
// scheme renders light. Resolve the shipped ids here until that fixture is fixed.
function theme(scheme: Scheme): CSSProperties {
  const shipped = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
  return (shipped ? { ...themeCssVariables(shipped), colorScheme: scheme } : {}) as CSSProperties;
}

const WORKSPACES = templateRailStub().rail.workspaces;
const SESSIONS = WORKSPACES.flatMap((workspace) => workspace.sessions);
const WAITING = SESSIONS.filter((session) => session.awaitingInput);

/** One frosted material for every floating surface, so the desktop reads as one system. */
const GLASS = 'bg-po-panel/75 backdrop-blur-2xl ring-1 ring-po-border-soft';

// The brand mark is served as /favicon.svg at runtime (MascotMark); the story renderer has
// no public directory, so the same artwork is inlined, as the Advanced story does.
const PO_MARK = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="80" fill="#1d704c"/><g stroke="#14271d" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"><circle cx="140" cy="158" r="58" fill="#14271d"/><circle cx="372" cy="158" r="58" fill="#14271d"/><path d="M256 130c-95 0-164 57-164 151 0 91 67 155 164 155s164-64 164-155c0-94-69-151-164-151Z" fill="#f5f3e9"/><ellipse cx="188" cy="268" rx="39" ry="49" transform="rotate(22 188 268)" fill="#14271d" stroke="none"/><ellipse cx="324" cy="268" rx="39" ry="49" transform="rotate(-22 324 268)" fill="#14271d" stroke="none"/><path d="M177 267h22c-1 14-21 14-22 0m136 0h22c-1 14-21 14-22 0" fill="#f5f3e9" stroke="none"/><circle cx="188" cy="272" r="4" fill="#14271d" stroke="none"/><circle cx="324" cy="272" r="4" fill="#14271d" stroke="none"/><path d="M240 313q16-11 32 0l-16 15Z" fill="#14271d" stroke-width="8"/><path d="M256 328v13m-20 1q23 20 47-5" fill="none" stroke-width="9"/></g></svg>',
)}`;

/* ── Wallpaper ───────────────────────────────────────────────────────────── */

/** The default backdrop: one surface step below the windows; a person's own backdrop replaces it. */
function Wallpaper() {
  return <div aria-hidden className="pointer-events-none absolute inset-0 bg-po-deep" />;
}

/* ── Activity widgets ────────────────────────────────────────────────────── */

type WidgetId = 'agents' | 'tasks' | 'git' | 'runners' | 'workflows' | 'usage';

const WIDGETS: Record<WidgetId, { name: string; icon: Icon; body: ReactNode }> = {
  agents: {
    name: 'Agents',
    icon: UsersIcon,
    body: (
      <div className="flex items-center gap-3">
        <span className="flex -space-x-2">
          {['PO', 'RE'].map((initials) => (
            <Avatar key={initials} className="size-8 rounded-full ring-2 ring-po-panel">
              <AvatarFallback className="bg-po-tint-green text-2xs font-semibold text-po-green">
                {initials}
              </AvatarFallback>
            </Avatar>
          ))}
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="text-lg font-semibold text-po-hi">1 working</span>
          <span className="truncate text-sm text-po-dim">po-developer · rail layout</span>
        </span>
      </div>
    ),
  },
  tasks: {
    name: 'Tasks',
    icon: TaskIcon,
    body: (
      <div className="flex flex-col gap-2">
        <span className="flex items-baseline justify-between">
          <span className="text-lg font-semibold text-po-hi">2 open</span>
          <span className="text-sm text-po-dim">1 of 3 done</span>
        </span>
        <span className="h-1.5 overflow-hidden rounded-full bg-po-rail">
          <span className="block h-full w-1/3 rounded-full bg-po-green" />
        </span>
      </div>
    ),
  },
  git: {
    name: 'Git',
    icon: BranchIcon,
    body: (
      <span className="flex items-baseline justify-between gap-3">
        <span className="font-mono text-lg font-semibold text-po-hi">main</span>
        <span className="text-sm">
          <span className="text-po-green">+12</span> <span className="text-po-red">−3</span>
        </span>
      </span>
    ),
  },
  runners: {
    name: 'Runners',
    icon: PlayCircleIcon,
    body: <span className="text-lg font-semibold text-po-hi">Idle</span>,
  },
  workflows: {
    name: 'Workflows',
    icon: WorkflowIcon,
    body: <span className="text-lg font-semibold text-po-hi">Idle</span>,
  },
  usage: {
    name: 'Usage',
    icon: ActivityIcon,
    body: (
      <span className="flex items-baseline justify-between">
        <span className="text-lg font-semibold text-po-hi">$0.04</span>
        <span className="text-sm text-po-dim">today · 3% context</span>
      </span>
    ),
  },
};

const ALL_WIDGETS = Object.keys(WIDGETS) as WidgetId[];

function Widget({ id, editing }: { id: WidgetId; editing?: boolean }) {
  const widget = WIDGETS[id];
  const Glyph = widget.icon;
  return (
    <section
      aria-label={widget.name}
      className={`relative flex flex-col gap-2 rounded-2xl px-4 py-3.5 shadow-sm ${GLASS}`}
    >
      {editing ? (
        <button
          type="button"
          aria-label={`Remove ${widget.name}`}
          className="absolute -top-1.5 -left-1.5 grid size-5 place-items-center rounded-full bg-po-panel text-po-dim shadow-md ring-1 ring-po-border hover:text-po-hi"
        >
          <span aria-hidden className="h-px w-2.5 bg-current" />
        </button>
      ) : null}
      <span className="flex items-center gap-1.5 text-sm font-medium text-po-dim">
        <Glyph aria-hidden className="size-3.5" />
        {widget.name}
      </span>
      {widget.body}
    </section>
  );
}

function Widgets({ widgets, editing }: { widgets: readonly WidgetId[]; editing?: boolean }) {
  const hidden = ALL_WIDGETS.filter((id) => !widgets.includes(id));
  return (
    <aside
      data-po-region={PO_REGIONS.activity}
      aria-label="Activity"
      className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto py-3 pr-3"
    >
      {widgets.map((id) => (
        <Widget key={id} id={id} editing={editing} />
      ))}
      {editing ? (
        <div className={`flex flex-col gap-0.5 rounded-2xl p-2 ${GLASS}`}>
          <span className="px-2 pt-1 pb-1 text-sm font-medium text-po-dim">Add a widget</span>
          {hidden.map((id) => {
            const Glyph = WIDGETS[id].icon;
            return (
              <button
                key={id}
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-base font-medium text-po-text hover:bg-po-rail"
              >
                <Glyph aria-hidden className="size-4 text-po-dim" />
                <span className="flex-1">{WIDGETS[id].name}</span>
                <PlusIcon aria-hidden className="size-3.5 text-po-dim" />
              </button>
            );
          })}
          {hidden.length === 0 ? <span className="px-2 pb-1 text-sm text-po-dim">Every widget is showing.</span> : null}
        </div>
      ) : null}
      <Button
        variant={editing ? 'primary' : 'ghost'}
        size="sm"
        className={`gap-1.5 self-center rounded-full ${editing ? 'px-5' : 'text-po-dim'}`}
      >
        {editing ? null : <SlidersIcon className="size-3.5" />}
        {editing ? 'Done' : 'Customise'}
      </Button>
    </aside>
  );
}

/* ── Windows ─────────────────────────────────────────────────────────────── */

function Control({ label, children }: { label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="grid size-6 place-items-center rounded-full text-po-dim hover:bg-po-rail hover:text-po-hi"
    >
      {children}
    </button>
  );
}

/** The frame every window shares; where it sits is the desktop's job (grid cell, float or maximised). */
function Frame({ win, children }: { win: Win; children: ReactNode }) {
  const active = win.activeTab ?? 0;
  return (
    <section
      aria-label={win.title}
      className={`flex h-full flex-col overflow-hidden rounded-2xl bg-po-panel/90 ring-1 backdrop-blur-2xl ${
        win.focused ? 'shadow-2xl ring-po-border' : 'shadow-lg ring-po-border-soft'
      }`}
    >
      <header className="grid h-11 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-3 select-none">
        <span />
        {/* The title opens the window menu: maximise, float, move to another cell. Keyboard users arrange from here. */}
        <button
          type="button"
          aria-label={`${win.title} window menu`}
          className="flex min-w-0 items-baseline gap-2 rounded-lg px-2.5 py-1 hover:bg-po-rail"
        >
          <span
            className={`truncate text-base first-letter:uppercase ${win.focused ? 'font-semibold text-po-hi' : 'font-medium text-po-dim'}`}
          >
            {win.title}
          </span>
          {win.subtitle ? <span className="truncate text-sm text-po-dim max-md:hidden">{win.subtitle}</span> : null}
        </button>
        <span className={`flex justify-end gap-1 ${win.focused ? '' : 'opacity-60'}`}>
          <Control label="Minimise">
            <span aria-hidden className="h-px w-2.5 bg-current" />
          </Control>
          <Control label={win.maximized ? 'Restore' : 'Maximise'}>
            {win.maximized ? <ShrinkIcon className="size-3" /> : <AppWindowIcon className="size-3" />}
          </Control>
          <Control label="Close">
            <CloseIcon className="size-3.5" />
          </Control>
        </span>
      </header>
      {win.tabs ? (
        <nav aria-label={`${win.title} tabs`} className="flex shrink-0 items-center gap-1 overflow-x-auto px-3 pb-2">
          {win.tabs.map((tab, index) => (
            <span
              key={tab.label}
              className={`flex h-8 shrink-0 items-center gap-0.5 rounded-lg pl-3 text-base ${tab.temporary ? 'pr-1' : 'pr-3'} ${
                index === active ? 'bg-po-rail font-semibold text-po-hi' : 'font-medium text-po-dim hover:bg-po-rail/60'
              }`}
            >
              <button type="button" aria-current={index === active ? 'page' : undefined} className="truncate pr-1">
                {tab.label}
              </button>
              {tab.temporary && index === active ? (
                <Control label={`Open ${tab.label} in its own window`}>
                  <AppWindowIcon className="size-3" />
                </Control>
              ) : null}
              {tab.temporary ? (
                <Control label={`Close ${tab.label}`}>
                  <CloseIcon className="size-3" />
                </Control>
              ) : null}
            </span>
          ))}
        </nav>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
    </section>
  );
}

function Message({ from, time, children }: { from: 'you' | 'po'; time?: string; children: ReactNode }) {
  if (from === 'you') {
    return (
      <div className="flex justify-end">
        <p className="max-w-4/5 rounded-2xl rounded-br-md bg-po-tint-green px-4 py-2.5 text-lg leading-relaxed text-po-hi">
          {children}
        </p>
      </div>
    );
  }
  return (
    <div className="flex items-start gap-3">
      <Avatar className="size-8 shrink-0 rounded-full">
        <AvatarFallback className="bg-po-green text-2xs font-semibold text-po-on-selected">PO</AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1 pt-1 text-lg leading-relaxed text-po-text">{children}</div>
      {time ? <time className="shrink-0 pt-1.5 text-sm text-po-dim">{time}</time> : null}
    </div>
  );
}

function Tool({ name, running }: { name: string; running?: boolean }) {
  return (
    <div className="ml-11 flex w-fit items-center gap-2 rounded-full bg-po-rail px-3 py-1 text-sm text-po-dim">
      {running ? (
        <LoaderIcon aria-hidden className="size-3.5 animate-spin text-po-yellow" />
      ) : (
        <CheckIcon aria-hidden className="size-3.5 text-po-green" />
      )}
      <span className="truncate font-mono">{name}</span>
    </div>
  );
}

function Composer() {
  return (
    <div data-po-region={PO_REGIONS.composer} className="mx-auto w-full max-w-3xl px-4 pb-4">
      <div className="flex flex-col gap-1 rounded-2xl bg-po-panel px-4 pt-3 pb-2 shadow-sm ring-1 ring-po-border">
        <p className="text-lg text-po-dim">Ask anything…</p>
        <div data-po-region={PO_REGIONS.controls} className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-md"
            aria-label="Add to this message"
            className="-ml-2 rounded-full text-po-dim"
          >
            <PlusIcon className="size-4" />
          </Button>
          <Button variant="ghost" size="sm" className="gap-1 rounded-full text-base font-medium text-po-dim">
            ponytail
            <ChevronDownIcon className="size-3" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="gap-1 rounded-full font-mono text-base text-po-dim max-md:hidden"
          >
            gpt-6.1-sol
            <ChevronDownIcon className="size-3" />
          </Button>
          <span className="flex-1" />
          <Button variant="primary" size="icon-md" aria-label="Send" className="rounded-full">
            <SendIcon className="size-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Reading width stays comfortable however wide the window grows. */
const READING = 'mx-auto flex w-full max-w-3xl flex-col gap-4';

function Conversation({ focused, rail }: { focused: boolean; rail: boolean }) {
  return (
    <>
      <div data-po-region={PO_REGIONS.content} className="min-h-0 flex-1 overflow-y-auto px-6 pt-2 pb-4">
        <div className={`${READING} *:shrink-0`}>
          {rail ? (
            <>
              <Message from="you">Tidy the session rail so long names wrap calmly.</Message>
              <Tool name="edit AdvancedRail.tsx" />
              <Message from="po" time="10:24">
                Long names now wrap onto two lines and the path keeps its end visible.
              </Message>
              <Tool name="nx test po-template-advanced" running />
            </>
          ) : (
            <>
              <Message from="po" time="10:19">
                Bumped the token schema and regenerated the fixtures.
              </Message>
              <Tool name="build › edit token.ts" running />
            </>
          )}
        </div>
      </div>
      {focused ? <Composer /> : <p className="px-6 pb-4 text-center text-sm text-po-dim">Click to focus and reply</p>}
    </>
  );
}

type Cue = 'ask' | 'asking';

/** The host's cue over a file canvas while the conversation is off screen: rose while Po waits on a question. */
function AskPoCue({ cue }: { cue: Cue }) {
  const asking = cue === 'asking';
  return (
    <Button
      variant={asking ? 'secondary' : 'outline'}
      size="md"
      aria-label={asking ? 'Po is asking you something. Open the conversation' : undefined}
      className={`absolute right-4 bottom-14 z-10 gap-2 rounded-full shadow-lg ${asking ? '' : 'bg-po-panel text-po-hi'}`}
    >
      <MessageIcon aria-hidden className="size-4" />
      {asking ? 'Po is asking' : 'Ask Po'}
    </Button>
  );
}

/** The conversation as the rail face and the phone sheet hold it: transcript, what a message is about, composer. */
function ConversationBody() {
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-4">
        <div className="flex flex-col gap-4 *:shrink-0">
          <Message from="you">Open the rail layout plan so we can tighten it.</Message>
          <Message from="po" time="10:24">
            It is open beside us. The status line rule repeats the truncation rule. Merge them?
          </Message>
          <Message from="you">Yes, merge them.</Message>
          <Tool name="edit rail-layout.md" />
          <Message from="po" time="10:25">
            Done. Three rules became two.
          </Message>
        </div>
      </div>
      <p className="flex min-w-0 items-center gap-1.5 px-5 pb-1.5 text-sm text-po-dim">
        <FileIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">About rail-layout.md</span>
      </p>
      <Composer />
    </>
  );
}

/** On a phone the cue opens this over the lower canvas, so the file stays in view above it. */
function ConversationSheet() {
  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-label="Conversation"
      className="absolute inset-x-0 bottom-0 z-20 flex h-[60%] flex-col overflow-hidden rounded-t-2xl bg-po-panel shadow-2xl ring-1 ring-po-border-soft"
    >
      <span aria-hidden className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-po-border" />
      <header className="flex h-11 shrink-0 items-center gap-2 pr-2 pl-5">
        <span className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">Conversation</span>
        <Button variant="ghost" size="icon-md" aria-label="Close conversation" className="text-po-dim">
          <CloseIcon aria-hidden className="size-4" />
        </Button>
      </header>
      <ConversationBody />
    </section>
  );
}

/**
 * A temporary tab a plugin opened, here a file. A plain one keeps the composer below it; a file canvas
 * (aside) gives it up for the rail's Conversation face, with the cue or the phone sheet as the way back.
 */
function PlanFile({ aside }: { aside?: { cue: Cue | null; sheet: boolean } }) {
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div data-po-region={PO_REGIONS.content} className="min-h-0 flex-1 overflow-y-auto px-6 pt-2 pb-4">
        <article className={`${READING} text-lg leading-relaxed text-po-text`}>
          <p className="font-mono text-sm text-po-dim">docs/plans/rail-layout.md</p>
          <h2 className="text-lg font-semibold text-po-hi">Rail layout</h2>
          <p>Long session names wrap onto two lines; the workspace path keeps its end visible.</p>
          <ul className="flex list-disc flex-col gap-1 pl-5">
            <li>Clamp names at two lines, never mid-word.</li>
            <li>Truncate paths from the start.</li>
            <li>Keep the status line to one row.</li>
          </ul>
        </article>
      </div>
      {aside ? (
        <footer className="flex h-11 shrink-0 items-center border-t border-po-border-soft px-5 text-sm text-po-dim">
          Markdown · 12 lines
        </footer>
      ) : (
        <Composer />
      )}
      {aside?.cue && !aside.sheet ? <AskPoCue cue={aside.cue} /> : null}
      {aside?.sheet ? <ConversationSheet /> : null}
    </div>
  );
}

function Settings() {
  const options = [
    ['Elegant', 'Chat first, with a quiet rail.'],
    ['Advanced', 'The full cockpit with persistent session navigation.'],
    ['Desktop', 'A calm desktop; sessions open in windows.'],
  ] as const;
  return (
    <div data-po-region={PO_REGIONS.settings} className="flex min-h-0 flex-1">
      <nav aria-label="Settings sections" className="flex w-44 shrink-0 flex-col gap-0.5 px-3 pb-3">
        {['General', 'Appearance', 'Profiles', 'Packages'].map((section) => (
          <span
            key={section}
            aria-current={section === 'Appearance' ? 'page' : undefined}
            className={`rounded-lg px-3 py-1.5 text-base ${section === 'Appearance' ? 'bg-po-rail font-semibold text-po-hi' : 'font-medium text-po-dim'}`}
          >
            {section}
          </span>
        ))}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col gap-2 px-4 pb-4">
        <h2 className="text-lg font-semibold text-po-hi">Template</h2>
        <div className="flex flex-col divide-y divide-po-border-soft rounded-xl bg-po-rail/60">
          {options.map(([name, description]) => (
            <label key={name} className="flex items-start gap-3 px-3.5 py-2.5">
              <input
                type="radio"
                name="template"
                aria-label={name}
                defaultChecked={name === 'Desktop'}
                className="mt-1 accent-po-green"
              />
              <span className="flex flex-col">
                <span className="text-base font-semibold text-po-hi">{name}</span>
                <span className="text-sm text-po-dim">{description}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ── Po menu ─────────────────────────────────────────────────────────────── */

function SessionRow({ session, open }: { session: WebTemplateRailSession; open: boolean }) {
  const failed = session.status.includes('failed');
  const running = session.status.startsWith('running') || session.status.startsWith('workflow ·');
  return (
    <button
      type="button"
      role="menuitem"
      className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-po-rail ${session.nested ? 'pl-8' : ''}`}
    >
      <span
        className={`grid size-8 shrink-0 place-items-center rounded-lg ${
          failed
            ? 'bg-po-tint-red text-po-red'
            : running
              ? 'bg-po-tint-yellow text-po-yellow'
              : 'bg-po-rail text-po-dim'
        }`}
      >
        {failed ? (
          <AlertIcon aria-hidden className="size-4" />
        ) : running ? (
          <LoaderIcon aria-hidden className="size-4 animate-spin" />
        ) : (
          <MessageIcon aria-hidden className="size-4" />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-base font-medium text-po-hi">{session.name}</span>
        <span className="truncate text-sm text-po-dim">{session.status}</span>
      </span>
      {session.awaitingInput ? (
        <span className="flex shrink-0 items-center">
          <span aria-hidden className="size-2 rounded-full bg-po-magenta" />
          <span className="sr-only">Waiting for you</span>
        </span>
      ) : null}
      {open ? <span className="shrink-0 rounded-full bg-po-rail px-2 py-0.5 text-sm text-po-dim">Open</span> : null}
    </button>
  );
}

function PoMenu({ empty, openIds }: { empty?: boolean; openIds: readonly string[] }) {
  return (
    <div
      role="menu"
      aria-label="Po"
      className={`absolute bottom-[4.75rem] left-3 z-30 flex max-h-[calc(100%-6rem)] w-[min(28rem,calc(100%-1.5rem))] flex-col overflow-hidden rounded-3xl shadow-2xl animate-po-pop ${GLASS}`}
    >
      <label className="m-4 mb-2 flex items-center gap-2.5 rounded-xl bg-po-panel px-3.5 py-2.5 ring-1 ring-po-border-soft">
        <SearchIcon aria-hidden className="size-4 text-po-dim" />
        <input
          aria-label="Search sessions"
          placeholder="Search sessions"
          className="min-w-0 flex-1 bg-transparent text-lg text-po-text outline-none placeholder:text-po-dim"
        />
      </label>
      <section
        data-po-region={PO_REGIONS.rail}
        aria-label="Sessions"
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-2"
      >
        {empty ? (
          <div className="flex flex-col items-center gap-3 px-6 py-8 text-center">
            <p className="text-base font-semibold text-po-hi">Nothing here yet</p>
            <p className="text-sm text-po-dim">Add a folder for Po to work in. Each session opens in its own window.</p>
            <Button variant="primary" size="md" className="gap-1.5 rounded-full px-4">
              <FolderIcon className="size-4" />
              Add workspace
            </Button>
          </div>
        ) : (
          WORKSPACES.map((workspace) => (
            <div key={workspace.id} className="flex flex-col">
              <span className="flex items-center justify-between px-3 pt-1 pb-1">
                <span className="text-sm font-semibold text-po-dim">{workspace.name}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`New session in ${workspace.name}`}
                  className="size-6 rounded-full text-po-dim"
                >
                  <PlusIcon className="size-3.5" />
                </Button>
              </span>
              {workspace.sessions.map((session) => (
                <SessionRow key={session.id} session={session} open={openIds.includes(session.id)} />
              ))}
              {workspace.sessions.length === 0 ? (
                <p className="px-3 py-1 text-sm text-po-dim">No sessions yet.</p>
              ) : null}
            </div>
          ))
        )}
      </section>
      <footer className="flex items-center gap-2 border-t border-po-border-soft bg-po-rail/50 px-4 py-3">
        <Avatar className="size-8 rounded-full">
          <AvatarFallback className="bg-po-tint-magenta text-2xs font-semibold text-po-magenta">AL</AvatarFallback>
        </Avatar>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-base font-semibold text-po-hi">Alex</span>
          <span className="truncate text-sm text-po-dim">Ponytail profile</span>
        </span>
        {empty ? null : (
          <Button
            variant="ghost"
            size="icon-md"
            aria-label="Add workspace"
            title="Add workspace"
            className="rounded-full text-po-dim"
          >
            <FolderIcon className="size-4" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-md"
          aria-label="Settings"
          title="Settings"
          className="rounded-full text-po-dim"
        >
          <GearIcon className="size-4" />
        </Button>
      </footer>
    </div>
  );
}

/* ── Bar ─────────────────────────────────────────────────────────────────── */

function BarButton({
  label,
  active,
  pressed,
  children,
}: {
  label: string;
  active?: boolean;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      className={`relative grid size-10 shrink-0 place-items-center rounded-xl ${active ? 'bg-po-panel text-po-hi shadow-sm' : 'text-po-dim hover:bg-po-panel/70'}`}
    >
      {children}
    </button>
  );
}

/** One bar button per stack: the top window's icon, and a count when tab windows sit on the session. */
function stacksOf(windows: readonly Win[]): { root: string; top: Win; size: number }[] {
  const order: string[] = [];
  const byRoot = new Map<string, Win[]>();
  for (const win of windows) {
    const root = win.stackOn ?? win.id;
    if (!byRoot.has(root)) order.push(root);
    byRoot.set(root, [...(byRoot.get(root) ?? []), win]);
  }
  return order.map((root) => {
    const members = byRoot.get(root) ?? [];
    return { root, top: members[members.length - 1] as Win, size: members.length };
  });
}

/** The right rail's tabs, as in Advanced's dock: Activity first, the session's plugin faces, Context last. */
type Face = 'activity' | 'conversation' | 'artifacts' | 'calendar' | 'help' | 'context';
type FaceEntry = { id: Face; label: string; icon: Icon; badge?: number };
const FACES: readonly FaceEntry[] = [
  { id: 'activity', label: 'Activity', icon: ActivityIcon },
  { id: 'artifacts', label: 'Artifacts', icon: FileIcon, badge: 86 },
  { id: 'calendar', label: 'Calendar', icon: CalendarIcon },
  { id: 'help', label: 'Help', icon: HelpIcon },
  { id: 'context', label: 'Context', icon: PuzzleIcon },
];
/** Second, after Activity, only while the focused window shows a file canvas. */
const CONVERSATION_FACE: FaceEntry = { id: 'conversation', label: 'Conversation', icon: MessageIcon };
const facesFor = (aside: boolean): readonly FaceEntry[] =>
  aside ? [FACES[0] as FaceEntry, CONVERSATION_FACE, ...FACES.slice(1)] : FACES;

function Bar({
  windows,
  menu,
  empty,
  face,
  faces = FACES,
}: {
  windows: readonly Win[];
  menu?: boolean;
  empty?: boolean;
  /** The rail face on show; none when the rail is hidden. */
  face: Face | null;
  faces?: readonly FaceEntry[];
}) {
  return (
    <footer className={`relative mx-3 mb-3 flex h-14 shrink-0 items-center gap-1 rounded-2xl px-2 shadow-lg ${GLASS}`}>
      <button
        type="button"
        aria-label="Open the Po menu"
        aria-haspopup="menu"
        aria-expanded={menu === true}
        className={`flex h-10 items-center gap-2 rounded-xl pr-3 pl-1.5 ${menu ? 'bg-po-panel shadow-sm' : 'hover:bg-po-panel/70'}`}
      >
        <img src={PO_MARK} alt="" aria-hidden className="size-7 rounded-lg shadow-sm" />
        <span className="text-base font-semibold text-po-hi max-sm:hidden">Po</span>
      </button>
      <span aria-hidden className="mx-1 h-6 w-px bg-po-border-soft" />
      <nav aria-label="Open windows" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {stacksOf(windows).map(({ root, top, size }) => (
          <BarButton
            key={root}
            label={size > 1 ? `${top.title}, ${size} windows stacked. Swap the stack` : top.title}
            active={top.focused}
            pressed={top.focused === true}
          >
            {top.settings ? (
              <GearIcon aria-hidden className="size-5" />
            ) : top.file ? (
              <FileIcon aria-hidden className="size-5" />
            ) : (
              <MessageIcon aria-hidden className="size-5" />
            )}
            {size > 1 ? (
              <span
                aria-hidden
                className="absolute -top-0.5 -right-0.5 grid size-4 place-items-center rounded-full bg-po-panel text-2xs font-semibold text-po-hi shadow-sm ring-1 ring-po-border"
              >
                {size}
              </span>
            ) : null}
            <span
              aria-hidden
              className={`absolute bottom-0.5 h-1 rounded-full ${top.focused ? 'w-4 bg-po-green' : top.minimized ? 'w-1 bg-po-faint' : 'w-1.5 bg-po-dim'}`}
            />
          </BarButton>
        ))}
      </nav>
      {WAITING.length > 0 && !empty ? (
        <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-po-tint-magenta px-2.5 py-1 text-sm text-po-magenta max-sm:hidden">
          <span aria-hidden className="size-1.5 rounded-full bg-po-magenta" />
          {WAITING.length} waiting for you
        </span>
      ) : null}
      <BarButton label="Remote access">
        <ShieldIcon aria-hidden className="size-4" />
      </BarButton>
      <span aria-hidden className="mx-1 h-6 w-px shrink-0 bg-po-border-soft max-sm:hidden" />
      {/* The rail's tabs live in the bar: one picks what the right column shows, picking it again hides it. */}
      <nav aria-label="Rail" className="flex shrink-0 items-center gap-0.5 max-sm:hidden">
        {faces.map(({ id, label, icon: Glyph, badge }) => (
          <BarButton key={id} label={face === id ? `Hide ${label}` : label} active={face === id} pressed={face === id}>
            <Glyph aria-hidden className="size-4" />
            {badge ? (
              <span
                aria-hidden
                className="absolute top-0.5 right-0 rounded-full bg-po-green px-1 text-2xs leading-4 font-semibold text-po-on-selected"
              >
                {badge}
              </span>
            ) : null}
          </BarButton>
        ))}
      </nav>
      <span className="sm:hidden">
        <BarButton label="Rail" active={face !== null} pressed={face !== null}>
          <ActivityIcon aria-hidden className="size-4" />
        </BarButton>
      </span>
      <span className="max-sm:hidden">
        <BarButton label="Language: English">
          <LanguagesIcon aria-hidden className="size-4" />
        </BarButton>
      </span>
      <time className="flex shrink-0 flex-col items-end px-2 leading-tight max-sm:hidden">
        <span className="text-base font-semibold text-po-hi">10:24</span>
        <span className="text-sm text-po-dim">Tue 10 Nov</span>
      </time>
    </footer>
  );
}

/** Any face other than Activity fills the right column with its own panel, here Artifacts. */
function FacePanel({ face }: { face: Face }) {
  const entry = [...FACES, CONVERSATION_FACE].find((candidate) => candidate.id === face) ?? FACES[0];
  const Glyph = entry?.icon ?? ActivityIcon;
  const folders = [
    ['compaction', 3],
    ['plans', 2],
    ['runtime', 4],
    ['style-system-renders', 77],
  ] as const;
  return (
    <aside
      data-po-region={PO_REGIONS.activity}
      aria-label={entry?.label}
      className="flex w-[22rem] shrink-0 flex-col py-3 pr-3 pl-2"
    >
      <section className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl shadow-sm ${GLASS}`}>
        <header className="flex h-11 shrink-0 items-center gap-2 px-4">
          <Glyph aria-hidden className="size-4 text-po-dim" />
          <span className="text-base font-semibold text-po-hi">{entry?.label}</span>
          <span className="flex-1" />
          {entry?.badge ? <span className="text-sm text-po-dim">{entry.badge} new</span> : null}
        </header>
        {face === 'conversation' ? (
          <ConversationBody />
        ) : face === 'artifacts' ? (
          <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-2">
            {folders.map(([name, count]) => (
              <span key={name} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 hover:bg-po-rail">
                <FolderIcon aria-hidden className="size-4 text-po-dim" />
                <span className="min-w-0 flex-1 truncate text-base text-po-hi">{name}</span>
                <span className="text-sm text-po-green">{count} unviewed</span>
              </span>
            ))}
          </div>
        ) : (
          <p className="px-4 text-sm text-po-dim">The {entry?.label} panel, as its package draws it.</p>
        )}
      </section>
    </aside>
  );
}

/* ── Desktop ─────────────────────────────────────────────────────────────── */

const DEFAULT_WIDGETS: readonly WidgetId[] = ['agents', 'tasks', 'git'];

/**
 * Windows float: drag anywhere, resize from any edge, overlap freely. A new window opens at a
 * default slot from the grid below, so the first one fills the free space and a big screen fits
 * more side by side. Moving or resizing a window gives it its own rect.
 */
// ponytail: the story picks `wide`; the real layout derives it from the desktop's width.
function slots(count: number, wide: boolean): readonly Rect[] {
  if (count <= 1) return [[0, 0, 100, 100]];
  if (count === 2)
    return [
      [0, 0, 50, 100],
      [50, 0, 50, 100],
    ];
  if (count === 3 && wide)
    return [
      [0, 0, 100 / 3, 100],
      [100 / 3, 0, 100 / 3, 100],
      [200 / 3, 0, 100 / 3, 100],
    ];
  if (count === 3)
    return [
      [0, 0, 50, 100],
      [50, 0, 50, 50],
      [50, 50, 50, 50],
    ];
  return [
    [0, 0, 50, 50],
    [50, 0, 50, 50],
    [0, 50, 50, 50],
    [50, 50, 50, 50],
  ];
}

function place(rect: Rect): CSSProperties {
  return { left: `${rect[0]}%`, top: `${rect[1]}%`, width: `${rect[2]}%`, height: `${rect[3]}%` };
}

function Body({ win, aside }: { win: Win; aside: { cue: Cue | null; sheet: boolean } }) {
  if (win.settings) return <Settings />;
  if (win.file || (win.activeTab ?? 0) > 0) return <PlanFile {...(win.aside ? { aside } : {})} />;
  return <Conversation focused={win.focused === true} rail={win.id === 'session:rail'} />;
}

function Desktop({
  scheme = 'light',
  windows = [],
  widgets = DEFAULT_WIDGETS,
  activity = true,
  face = 'activity',
  editing,
  menu,
  snap,
  wide = false,
  empty,
  frame,
  asking,
  sheet,
}: {
  scheme?: Scheme;
  /** Back to front. A window with `stackOn` sits on its session's window, in the same place. */
  windows?: readonly Win[];
  /** The person's chosen Activity widgets, in their order. */
  widgets?: readonly WidgetId[];
  activity?: boolean;
  /** The rail face on show while the rail is open. */
  face?: Face;
  editing?: boolean;
  menu?: boolean;
  /** Where a dragged window lands if released now. */
  snap?: Rect;
  /** A big screen: three windows open side by side. */
  wide?: boolean;
  empty?: boolean;
  /** A fixed device frame, for the narrow target. */
  frame?: { width: number; height: number };
  /** Po waits on a question while the conversation is off screen. */
  asking?: boolean;
  /** Phone width: the cue opened the conversation sheet. */
  sheet?: boolean;
}) {
  const shownFace = activity ? face : null;
  const showWidgets = shownFace === 'activity' && !frame && widgets.length > 0;
  const faces = facesFor(windows.some((win) => win.focused && win.aside));
  const aside = {
    cue: shownFace === 'conversation' ? null : asking ? ('asking' as const) : ('ask' as const),
    sheet: sheet === true,
  };
  const openIds = windows.filter((win) => !win.settings && !win.file).map((win) => win.id.slice('session:'.length));
  const stacks = stacksOf(windows.filter((win) => !win.settings));
  const defaults = slots(stacks.length, wide);
  const slotOf = (win: Win): Rect => {
    const index = stacks.findIndex((stack) => stack.root === (win.stackOn ?? win.id));
    return defaults[index] ?? [0, 0, 100, 100];
  };
  const rectOf = (win: Win): Rect => (win.maximized ? [0, 0, 100, 100] : (win.rect ?? slotOf(win)));
  /** Where a window sits in its stack: the top one drops a step so the ones under it peek out above. */
  const depth = (win: Win): 'alone' | 'top' | 'under' => {
    const stack = stacks.find((entry) => entry.root === (win.stackOn ?? win.id));
    if (stack === undefined || stack.size < 2) return 'alone';
    return stack.top.id === win.id ? 'top' : 'under';
  };
  const STACKED = { alone: '', top: 'pt-5', under: 'origin-top scale-96' } as const;
  const shown = windows.filter((win) => !win.minimized);
  return (
    <div
      style={{ ...theme(scheme), ...frame }}
      className={`relative isolate flex flex-col overflow-hidden font-sans text-po-text ${frame ? 'rounded-[2rem] ring-1 ring-po-border' : 'h-screen w-screen'}`}
    >
      <Wallpaper />
      <div className="relative flex min-h-0 flex-1">
        <main aria-label="Desktop" className="relative isolate min-h-0 min-w-0 flex-1 p-1.5">
          <div className="relative h-full">
            {shown.length === 0 && !menu ? (
              <p className="absolute inset-0 grid place-items-center text-base text-po-dim">
                {empty ? 'Open Po to add a folder to work in.' : 'Open Po to pick up a session.'}
              </p>
            ) : null}
            {snap ? (
              <div aria-hidden style={place(snap)} className="absolute z-10 p-1.5">
                <div className="h-full rounded-2xl bg-po-panel/40 ring-2 ring-po-green backdrop-blur-sm animate-po-fade" />
              </div>
            ) : null}
            {shown.map((win) => (
              <div
                key={win.id}
                style={place(rectOf(win))}
                className={`absolute p-1.5 transition-transform ${win.focused ? 'z-20' : ''} ${STACKED[depth(win)]}`}
              >
                <Frame win={win}>
                  <Body win={win} aside={aside} />
                </Frame>
              </div>
            ))}
          </div>
        </main>
        {showWidgets ? <Widgets widgets={widgets} editing={editing} /> : null}
        {shownFace !== null && shownFace !== 'activity' && !frame ? <FacePanel face={shownFace} /> : null}
      </div>
      <Bar windows={windows} menu={menu} empty={empty} face={frame ? null : shownFace} faces={faces} />
      {menu ? <PoMenu empty={empty} openIds={openIds} /> : null}
    </div>
  );
}

/* ── Stories ─────────────────────────────────────────────────────────────── */

const FOCUSED: Win = { id: 'session:rail', title: 'rail redesign', subtitle: 'po · main', focused: true };
const WATCHING: Win = { id: 'session:rail-workflow', title: 'release-hardening', subtitle: 'read only' };
const THIRD: Win = { id: 'session:tokens', title: 'token schema', subtitle: 'design-system · main' };
/** A temporary tab opened in its own window: it stacks on its session's window. */
const FILE: Win = {
  id: 'tab:rail-layout',
  title: 'rail-layout.md',
  subtitle: 'rail redesign',
  file: true,
  stackOn: 'session:rail',
};
const RAIL_TABS: readonly Tab[] = [{ label: 'Chat' }, { label: 'Diff · 3 files', temporary: true }];

const meta = { title: 'Templates/Desktop/Desktop design', component: Desktop, tags: ['style-system', 'mockup'] };
export default meta;

/** Clean by default: one session opens at its default slot, filling the space beside the widgets. */
export const Playground = { render: () => <Desktop windows={[FOCUSED]} /> };

export const Dark = { render: () => <Desktop scheme="dark" windows={[FOCUSED]} /> };

/** The Po menu: search, every session by workspace, and the person's own corner at the foot. */
export const Menu = { render: () => <Desktop windows={[FOCUSED]} menu /> };

export const MenuDark = { render: () => <Desktop scheme="dark" windows={[FOCUSED]} menu /> };

/** Customising Activity: remove with the minus, add from the tray, then Done. */
export const CustomiseActivity = { render: () => <Desktop windows={[FOCUSED]} editing /> };

/** Another person's choice: usage first, then workflows and runners. */
export const ChosenWidgets = {
  render: () => <Desktop windows={[FOCUSED]} widgets={['usage', 'workflows', 'runners']} />,
};

/** Another rail tab picked in the bar: its panel takes the right column in place of the widgets. */
export const RailTab = { render: () => <Desktop windows={[FOCUSED]} face="artifacts" /> };

export const RailTabDark = { render: () => <Desktop scheme="dark" windows={[FOCUSED]} face="artifacts" /> };

/** Activity hidden: the default slot takes the whole desktop. */
export const ActivityHidden = { render: () => <Desktop windows={[FOCUSED]} activity={false} /> };

/** Two sessions open side by side; the second reads along until it is focused. */
export const TwoSessions = { render: () => <Desktop windows={[FOCUSED, WATCHING]} /> };

/** Three sessions: the first takes the tall slot, the others stack beside it. */
export const ThreeSessions = { render: () => <Desktop windows={[FOCUSED, WATCHING, THIRD]} /> };

/** A big screen opens all three side by side; no wallpaper left unused. Render at 2560×1440. */
export const BigScreen = { render: () => <Desktop wide windows={[FOCUSED, WATCHING, THIRD]} /> };

/** Windows float: the second was moved and resized, and overlaps the first. */
export const Floating = {
  render: () => (
    <Desktop
      windows={[
        { ...FOCUSED, focused: false },
        { ...WATCHING, focused: true, rect: [34, 12, 48, 72] },
      ]}
    />
  ),
};

/** Dragging a window to the right edge: the outline is the half it fills on release. */
export const SnapPreview = {
  render: () => (
    <Desktop
      windows={[
        { ...FOCUSED, focused: false },
        { ...WATCHING, focused: true, rect: [56, 10, 40, 70] },
      ]}
      snap={[50, 0, 50, 100]}
    />
  ),
};

/** Temporary tabs a plugin opened sit under the window title, beside Chat; close or open one in its own window. */
export const TemporaryTabs = {
  render: () => (
    <Desktop
      windows={[
        {
          ...FOCUSED,
          tabs: [
            { label: 'Chat' },
            { label: 'rail-layout.md', temporary: true },
            { label: 'Diff · 3 files', temporary: true },
          ],
          activeTab: 1,
        },
        WATCHING,
      ]}
    />
  ),
};

/** The tab opened in its own window, stacked on its session. The bar button shows the stack; click it to swap. */
export const TabWindowStack = {
  render: () => (
    <Desktop windows={[{ ...FOCUSED, focused: false, tabs: RAIL_TABS }, { ...FILE, focused: true }, WATCHING]} />
  ),
};

/** After clicking the bar button: the session comes to the front and the file waits behind it. */
export const TabWindowSwapped = {
  render: () => <Desktop windows={[FILE, { ...FOCUSED, tabs: RAIL_TABS }, WATCHING]} />,
};

/** The focused session maximised; the other waits in the bar. */
export const Maximized = {
  render: () => (
    <Desktop
      windows={[
        { ...FOCUSED, maximized: true },
        { ...WATCHING, minimized: true },
      ]}
      activity={false}
    />
  ),
};

/** Settings floats in front of the sessions. */
export const SettingsOpen = {
  render: () => (
    <Desktop
      windows={[
        { ...FOCUSED, focused: false },
        WATCHING,
        { id: 'settings', title: 'Settings', rect: [18, 10, 56, 72], settings: true, focused: true },
      ]}
    />
  ),
};

/** Nothing open: the wallpaper and one quiet line. */
export const Clean = { render: () => <Desktop /> };

/** No workspaces yet: the menu offers the one next step. */
export const Empty = { render: () => <Desktop empty menu widgets={[]} /> };

/** A phone-width browser: one column, windows open maximised and Activity lives behind the bar button. */
export const Narrow = {
  render: () => (
    <Desktop
      frame={{ width: 390, height: 844 }}
      windows={[
        { ...FOCUSED, maximized: true },
        { ...WATCHING, minimized: true },
      ]}
    />
  ),
};

/** A file canvas in the focused window: its composer moves to the rail as the second face, Conversation. */
const AUTHOR: Win = {
  ...FOCUSED,
  tabs: [{ label: 'Chat' }, { label: 'rail-layout.md', temporary: true }],
  activeTab: 1,
  aside: true,
};
/** The conversation beside the canvas, picked in the bar like any rail tab. */
export const Authoring = { render: () => <Desktop windows={[AUTHOR]} face="conversation" /> };
export const AuthoringDark = { render: () => <Desktop scheme="dark" windows={[AUTHOR]} face="conversation" /> };
/** Rail hidden: the cue at the canvas's bottom right opens the rail on Conversation. */
export const AuthoringRailClosed = { render: () => <Desktop windows={[AUTHOR]} activity={false} /> };
/** Po waits on a question: the cue turns rose, and the rail still never opens on its own. */
export const AuthoringAsking = { render: () => <Desktop windows={[AUTHOR]} activity={false} asking /> };
/** Phone width: the window fills the screen and the cue opened the sheet over the lower canvas. */
export const AuthoringNarrow = {
  render: () => <Desktop frame={{ width: 390, height: 844 }} windows={[{ ...AUTHOR, maximized: true }]} sheet />,
};

/** A workflow step's session window, opened from its workflow, stacks on the workflow's window in its place. */
const STEP: Win = {
  id: 'session:release-step',
  title: 'In-process Smoke: build > edit session.ts',
  subtitle: 'Step of release-hardening',
  focused: true,
  stackOn: WATCHING.id,
};
export const WorkflowStepStack = {
  render: () => <Desktop windows={[{ ...FOCUSED, focused: false }, WATCHING, STEP]} />,
};
export const WorkflowStepStackDark = {
  render: () => <Desktop scheme="dark" windows={[{ ...FOCUSED, focused: false }, WATCHING, STEP]} />,
};
