/*
 * Design target: authoring keeps the conversation beside the canvas. While a canvas tab is open, the
 * composer leaves the bottom of the canvas for a Conversation face in the dock, so the canvas gets the
 * full height. With that face off screen, an "Ask Po" cue at the canvas's bottom right opens it; it turns
 * rose while Po waits on a question. On a phone the cue opens a sheet over the lower canvas instead. The
 * frame, top bar, transcript and composer are the real views over seeded stores; the canvas, cue, sheet and
 * the dock's face are mockups. Mockup only: nothing here is wired, and runtime code never imports it.
 */
import type { DockFaceContribution } from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  Button,
  CalendarIcon,
  CloseIcon,
  EditIcon,
  FileIcon,
  MessageIcon,
} from '@agimon-ai/po-web-components';
import { openTransientTab, sessionsStore } from '@agimon-ai/po-web-dashboard';
import {
  STORY_SESSION_ID,
  StoryFrame,
  seedConversationStory,
  seedSettingsStory,
  storyTheme,
} from '@agimon-ai/po-web-dashboard/testing';
import { Composer, DockTabs, QuietTurn, SessionTranscriptView, TopBar } from '@agimon-ai/po-web-dashboard/views';

import { ElegantRailedLayout } from './ElegantConversation';

const TAB_ID = 'po-author-document-brief';
const FILE = 'project-brief.md';

type Dock = 'conversation' | 'closed';
type Cue = 'ask' | 'asking';

const DONE = [
  { kind: 'user', id: 'u1', text: 'Open the project brief so we can tighten it.' },
  {
    kind: 'tool',
    id: 't1',
    toolCallId: 'c1',
    name: 'open_authoring_file',
    args: { path: FILE },
    argSummary: FILE,
    result: { content: [{ type: 'text', text: 'Opened beside the conversation.' }], details: undefined },
    output: 'Opened beside the conversation.',
    isError: false,
    running: false,
  },
  {
    kind: 'assistant',
    id: 'a1',
    text: 'It is open beside us. **Background** repeats the goals table. Shall I cut it to two lines?',
    thinking: '',
    streaming: false,
  },
  { kind: 'settled', id: 's1', tools: 1 },
  { kind: 'user', id: 'u2', text: 'Yes, and move "What changes" above Background.' },
  {
    kind: 'tool',
    id: 't2',
    toolCallId: 'c2',
    name: 'edit',
    args: { path: FILE },
    argSummary: FILE,
    result: { content: [{ type: 'text', text: 'Applied 2 edits.' }], details: undefined },
    output: 'Applied 2 edits.',
    isError: false,
    running: false,
  },
  {
    kind: 'assistant',
    id: 'a2',
    text: 'Done. The table now leads and Background is two lines. The file went from 117 to 104 lines.',
    thinking: '',
    streaming: false,
  },
  { kind: 'settled', id: 's2', tools: 1 },
] as const;

const RUNNING = [
  ...DONE.slice(0, 5),
  {
    kind: 'tool',
    id: 't2',
    toolCallId: 'c2',
    name: 'edit',
    args: { path: FILE },
    argSummary: FILE,
    result: null,
    output: '',
    isError: false,
    running: true,
  },
] as const;

/** The faces the screenshot's dock shows, with Conversation added right after the host's Activity. */
const FACES = [
  { id: 'conversation', label: 'Conversation', icon: MessageIcon, order: 0, panel: () => null },
  { id: 'files', label: 'Files', icon: FileIcon, order: 10, panel: () => null },
  { id: 'authoring', label: 'Author', icon: EditIcon, order: 30, panel: () => null },
  { id: 'calendar', label: 'Calendar', icon: CalendarIcon, order: 40, panel: () => null },
] satisfies DockFaceContribution[];

/** The cue the host floats over any file canvas while the conversation is off screen: rose when Po is asking. */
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

/** What the dock's Conversation face and the phone sheet both hold: the quiet transcript, what the message is about, the composer. */
function ConversationBody() {
  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <SessionTranscriptView
          sessionId={STORY_SESSION_ID}
          options={{ compact: true }}
          renderTurn={QuietTurn}
          showThinking={false}
          watch={() => () => undefined}
        />
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-2 pb-3">
        {/* Says what the message carries, since the composer no longer sits on the file it is about. */}
        <p className="flex min-w-0 items-center gap-1.5 px-5 text-sm text-po-dim">
          <FileIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">About {FILE}</span>
        </p>
        <Composer quiet />
      </div>
    </>
  );
}

/** The phone's conversation: a sheet over the lower canvas, like video comments, so the file stays in view above it. */
function ConversationSheet() {
  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-label="Conversation"
      className="absolute inset-x-0 bottom-0 z-20 flex h-[60%] flex-col overflow-hidden rounded-t-2xl border-t border-po-border-soft bg-po-bg shadow-2xl"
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

/** Stand-in for po-author's document panel: its header, the page, and its footer line. */
function Canvas({ cue, sheet = false }: { cue?: Cue; sheet?: boolean }) {
  return (
    <section className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-po-border-soft px-5">
        <FileIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
        <span className="min-w-0 flex-1 truncate text-base font-medium text-po-hi">project-brief · {FILE}</span>
        <Button variant="outline" size="sm">
          Edit
        </Button>
        <Button variant="outline" size="sm" disabled>
          Save
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 max-md:px-3 max-md:py-3">
        <article className="mx-auto flex max-w-[860px] flex-col gap-4 rounded-lg border border-po-border-soft bg-po-panel px-10 py-8 text-lg leading-relaxed text-po-text max-md:px-4 max-md:py-4">
          <h1 className="text-2xl font-semibold text-po-hi">Project brief</h1>
          <table className="w-full border-collapse text-base">
            <tbody>
              {[
                ['Purpose', 'What this project should deliver, and for whom.'],
                ['Status', 'Draft for review'],
                ['Owner', 'Product team'],
              ].map(([field, value]) => (
                <tr key={field}>
                  <th className="w-32 border border-po-border px-3 py-2 text-left font-semibold text-po-hi">{field}</th>
                  <td className="border border-po-border px-3 py-2">{value}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2 className="text-xl font-semibold text-po-hi">What changes</h2>
          <table className="w-full border-collapse text-base">
            <thead>
              <tr>
                {['Area', 'Today', 'After'].map((heading) => (
                  <th key={heading} className="border border-po-border px-3 py-2 text-left font-semibold text-po-hi">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[
                ['Sign-up', 'Three steps.', 'One step.'],
                ['Storage', 'Files stay on each device.', 'Files sync across devices.'],
                ['Support', 'Email only.', 'No change.'],
              ].map((row) => (
                <tr key={row[0]}>
                  {row.map((cell) => (
                    <td key={cell} className="border border-po-border px-3 py-2 align-top">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <h2 className="text-xl font-semibold text-po-hi">Background</h2>
          <p>The current sign-up asks for the same details twice, and most people stop at the second step.</p>
          <p>This brief covers the first release: one sign-up step and files that follow the person.</p>
        </article>
      </div>
      <footer className="flex h-11 shrink-0 items-center gap-2 border-t border-po-border-soft px-5 text-sm text-po-dim">
        Markdown · 104 lines
      </footer>
      {/* The host's cue, above the canvas footer so the panel's own footer stays readable. */}
      {cue && !sheet ? <AskPoCue cue={cue} /> : null}
      {sheet ? <ConversationSheet /> : null}
    </section>
  );
}

/** The dock's frame as ActivityDock draws it, showing the proposed Conversation face. */
type Group = 'panel' | 'linked';

function Face({
  icon: Icon,
  label,
  active = false,
  badge,
}: {
  icon: typeof FileIcon;
  label: string;
  active?: boolean;
  badge?: number;
}) {
  return (
    <span
      role="tab"
      aria-selected={active}
      aria-label={label}
      title={label}
      className={`relative flex shrink-0 items-center border-b-2 pt-2 pb-3 ${active ? 'border-po-green text-po-hi' : 'border-transparent text-po-text'}`}
    >
      <Icon aria-hidden className="size-5" />
      {badge ? (
        <span className="absolute top-0.5 -right-2 rounded-full bg-po-green px-1 text-2xs leading-4 font-semibold text-po-on-selected">
          {badge}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Proposal: Conversation sits right after the face of the plugin whose canvas gave up the prompt (Author),
 * and the pair reads as one group. 'panel' backs the pair with a soft surface; 'linked' draws a jade line
 * over it, echoing the jade tab of the open file in the top bar.
 */
function GroupedTabs({ group }: { group: Group }) {
  return (
    <div role="tablist" aria-label="Dock view" className="flex min-w-0 items-end gap-5">
      <Face icon={ActivityIcon} label="Activity" />
      <Face icon={FileIcon} label="Files" badge={1} />
      <div
        role="group"
        aria-label={`Working on ${FILE}`}
        className={
          group === 'panel'
            ? 'flex items-end gap-4 rounded-t-lg bg-po-panel px-2.5'
            : 'relative flex items-end gap-4 px-1'
        }
      >
        {group === 'linked' ? (
          <span aria-hidden className="absolute inset-x-0 top-0 h-0.5 rounded-full bg-po-green/60" />
        ) : null}
        <Face icon={EditIcon} label="Author" />
        <Face icon={MessageIcon} label={`Conversation about ${FILE}`} active />
      </div>
      <Face icon={CalendarIcon} label="Calendar" />
    </div>
  );
}

/** The dock's frame as ActivityDock draws it, showing the proposed Conversation face. */
function ConversationDock({ group }: { group?: Group }) {
  return (
    <aside className="flex w-[360px] shrink-0 flex-col overflow-hidden border-l border-po-border-soft bg-po-rail">
      {/* gap-4 rather than ActivityDock's gap-6, so a sixth face fits the strip without scrolling. */}
      <div className="flex h-16 shrink-0 items-end gap-4 border-b border-po-border-soft px-5">
        {group ? (
          <GroupedTabs group={group} />
        ) : (
          <DockTabs contributed={FACES} active="conversation" onSelect={() => undefined} badges={{ files: 1 }} />
        )}
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon"
          aria-label="Hide activity"
          title="Hide activity"
          className="mb-4 text-po-dim"
        >
          <CloseIcon aria-hidden className="size-3.5" />
        </Button>
      </div>
      <section aria-label="Conversation" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ConversationBody />
      </section>
    </aside>
  );
}

function Authoring({
  scheme = 'dark',
  dock = 'conversation',
  running = false,
  asking = false,
  phone,
  group,
}: {
  scheme?: 'light' | 'dark';
  dock?: Dock;
  running?: boolean;
  /** Po waits on a question while the conversation is off screen. */
  asking?: boolean;
  /** Phone width: the sheet closed (cue showing) or open. Render at 390×844. */
  phone?: 'closed' | 'open';
  /** Proposal for grouping Conversation with the canvas plugin's face. */
  group?: Group;
}) {
  const docked = dock === 'conversation' && phone === undefined;
  seedSettingsStory();
  seedConversationStory(
    { entries: [...(running ? RUNNING : DONE)] as never, streaming: running },
    { draft: running ? 'Also bold the dates' : '' },
  );
  sessionsStore.setState((state) => {
    const meta = state.byId[STORY_SESSION_ID]!;
    return {
      ...state,
      byId: {
        ...state.byId,
        [STORY_SESSION_ID]: { ...meta, canInteract: true, summary: { ...meta.summary, name: 'dev-plan' } },
      },
    };
  });
  openTransientTab(STORY_SESSION_ID, {
    id: TAB_ID,
    label: 'project-brief',
    panel: () => null,
    retainComposer: true,
  });
  return (
    <div style={storyTheme(scheme)} className="h-screen w-screen">
      <StoryFrame path={`/session/${STORY_SESSION_ID}/${TAB_ID}`} className="h-full w-full min-w-0 bg-po-bg">
        <ElegantRailedLayout
          view="panel"
          navigationOpen={phone === undefined}
          desktopActivityOpen={docked}
          mobileActivityOpen={false}
          onNavigationOpenChange={() => undefined}
          onDesktopActivityOpenChange={() => undefined}
          onMobileActivityOpenChange={() => undefined}
          onDismiss={() => undefined}
          slots={{
            header: (options) => (
              <TopBar {...options} view={TAB_ID} onShowSessions={() => undefined} onShowActivity={() => undefined} />
            ),
            notices: null,
            content: <Canvas cue={docked ? undefined : asking ? 'asking' : 'ask'} sheet={phone === 'open'} />,
            composer: null,
            controls: null,
            activity: docked ? <ConversationDock {...(group ? { group } : {})} /> : null,
          }}
        />
      </StoryFrame>
    </div>
  );
}

const meta = {
  title: 'Templates/Elegant/Authoring design',
  component: Authoring,
  tags: ['style-system', 'mockup'],
};

export default meta;
/** The conversation docked beside a canvas, the canvas at full height. */
export const Playground = { render: () => <Authoring /> };
export const Light = { render: () => <Authoring scheme="light" /> };
/** Po editing the file while the person keeps reading; the composer steers or queues. */
export const Running = { render: () => <Authoring running /> };
/** Proposal: Conversation beside Author, the pair backed by a soft surface. */
export const GroupedPanel = { render: () => <Authoring group="panel" /> };
/** Proposal: Conversation beside Author, a jade line over the pair echoing the open file's tab. */
export const GroupedLinked = { render: () => <Authoring group="linked" /> };
/** Dock hidden: the canvas takes the width and the "Ask Po" cue opens the dock on Conversation. */
export const DockClosed = { render: () => <Authoring dock="closed" /> };
export const DockClosedLight = { render: () => <Authoring dock="closed" scheme="light" /> };
/** Po waits on a question while the dock is hidden: the cue turns rose, and the rail still never opens on its own. */
export const Asking = { render: () => <Authoring dock="closed" asking /> };
export const AskingLight = { render: () => <Authoring dock="closed" asking scheme="light" /> };
/** Phone width, render at 390×844: the canvas fills the screen and the cue waits at its bottom right. */
export const Phone = { render: () => <Authoring phone="closed" /> };
/** The cue opened the sheet: the file stays in view above, the conversation and composer below. */
export const PhoneSheet = { render: () => <Authoring phone="open" /> };
export const PhoneSheetLight = { render: () => <Authoring phone="open" scheme="light" /> };
