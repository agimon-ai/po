import { Button, CloseIcon, FileIcon, MessageIcon } from '@agimon-ai/po-web-components';
import {
  openTransientTab,
  sessionStoreFor,
  sessionsStore,
  setDockTab,
  setPagedHistory,
  type TimelineEntry,
} from '@agimon-ai/po-web-dashboard';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import {
  STORY_SESSION_ID,
  StoryFrame,
  seedConversationStory,
  seedSettingsStory,
  storyTheme,
} from '@agimon-ai/po-web-dashboard/testing';
import { ActivityDock, Composer, SessionTranscriptView, TopBar } from '@agimon-ai/po-web-dashboard/views';
import { type ReactNode, useEffect, useState } from 'react';

import { AdvancedConversation } from './AdvancedConversation';
import { AdvancedLayout } from './AdvancedLayout';

const meta = { title: 'Templates/Advanced/Conversation', component: AdvancedConversation, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedSettingsStory();
    seedConversationStory({}, { draft: 'Review the mobile layout next.' });
    return (
      <StoryFrame path="/session/story-session" className="h-screen w-screen min-w-0 bg-po-bg">
        <AdvancedConversation />
      </StoryFrame>
    );
  },
};

export const Empty = {
  render: () => {
    seedSettingsStory();
    seedConversationStory({ entries: [] });
    return (
      <StoryFrame path="/session/story-session" className="h-screen w-screen min-w-0 bg-po-bg">
        <AdvancedConversation />
      </StoryFrame>
    );
  },
};

/*
 * Design target (mockup): authoring in Advanced. A file canvas gives up the composer; at 1024px and up the
 * conversation is the dock's second face, and with the dock closed an "Ask Po" cue sits at the canvas's
 * bottom right beside the Activity strip. Below 1024px, where Advanced's dock is a drawer, the cue opens
 * a sheet over the lower canvas instead. Frame, top bar, dock, transcript and composer are the real views;
 * the canvas, cue and sheet are mockups. Runtime code never imports this.
 */
const TAB_ID = 'po-author-document-rail-layout';
const FILE = 'docs/plans/rail-layout.md';

const ENTRIES = [
  { kind: 'user', id: 'u1', text: 'Open the rail layout plan so we can tighten it.' },
  {
    kind: 'assistant',
    id: 'a1',
    text: 'It is open beside us. The status line rule repeats the truncation rule. Shall I merge them?',
    thinking: '',
    streaming: false,
  },
  { kind: 'user', id: 'u2', text: 'Yes, merge them.' },
  { kind: 'assistant', id: 'a2', text: 'Done. Three rules became two.', thinking: '', streaming: false },
] as const;

function AskPoCue({ onOpen }: { onOpen: () => void }) {
  return (
    <Button
      variant="outline"
      size="md"
      onClick={onOpen}
      className="absolute right-4 bottom-14 z-10 gap-2 rounded-full bg-po-panel text-po-hi shadow-lg"
    >
      <MessageIcon aria-hidden className="size-4" />
      Ask Po
    </Button>
  );
}

function ConversationBody() {
  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <SessionTranscriptView
          sessionId={STORY_SESSION_ID}
          options={{ compact: true }}
          showThinking={false}
          watch={() => () => undefined}
        />
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-2 pb-3">
        <p className="flex min-w-0 items-center gap-1.5 px-2 text-sm text-po-dim">
          <FileIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">About rail-layout.md</span>
        </p>
        {/* Quiet, since the plain composer's hint wraps into a column at the dock's 360px. */}
        <Composer quiet />
      </div>
    </>
  );
}

function ConversationSheet({ onClose }: { onClose: () => void }) {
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
        <Button
          variant="ghost"
          size="icon-md"
          aria-label="Close conversation"
          className="text-po-dim"
          onClick={onClose}
        >
          <CloseIcon aria-hidden className="size-4" />
        </Button>
      </header>
      <ConversationBody />
    </section>
  );
}

/** Stand-in for po-author's document panel. */
function Canvas({ cue, sheet }: { cue: boolean; sheet: boolean }) {
  // Starts as the story asks; the cue opens the sheet and its close button dismisses it.
  const [sheetOpen, setSheetOpen] = useState(sheet);
  return (
    <section className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-po-border-soft px-4">
        <FileIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
        <span className="min-w-0 flex-1 truncate text-base font-medium text-po-hi">rail-layout · {FILE}</span>
        <Button variant="outline" size="sm">
          Edit
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
        <article className="mx-auto flex max-w-3xl flex-col gap-3 text-lg leading-relaxed text-po-text">
          <h1 className="text-2xl font-semibold text-po-hi">Rail layout</h1>
          <p>Long session names wrap onto two lines; the workspace path keeps its end visible.</p>
          <ul className="flex list-disc flex-col gap-1 pl-5">
            <li>Clamp names at two lines, never mid-word.</li>
            <li>Truncate paths from the start and keep the status line to one row.</li>
          </ul>
        </article>
      </div>
      <footer className="flex h-11 shrink-0 items-center gap-2 border-t border-po-border-soft px-4 text-sm text-po-dim">
        Markdown · 12 lines
      </footer>
      {cue && !sheetOpen ? <AskPoCue onOpen={() => setSheetOpen(true)} /> : null}
      {sheetOpen ? <ConversationSheet onClose={() => setSheetOpen(false)} /> : null}
    </section>
  );
}

function AuthoringStory({ dock, sheet = false }: { dock: boolean; sheet?: boolean }) {
  seedSettingsStory();
  seedConversationStory({ entries: [...ENTRIES] as never });
  sessionsStore.setState((state) => {
    const session = state.byId[STORY_SESSION_ID]!;
    return { ...state, byId: { ...state.byId, [STORY_SESSION_ID]: { ...session, canInteract: true } } };
  });
  openTransientTab(STORY_SESSION_ID, { id: TAB_ID, label: 'rail-layout', panel: () => null, retainComposer: true });
  setDockTab(STORY_SESSION_ID, 'conversation');
  return (
    <div style={storyTheme('dark')} className="h-screen w-screen">
      <StoryFrame path={`/session/${STORY_SESSION_ID}/${TAB_ID}`} className="h-full w-full min-w-0 bg-po-bg">
        <AdvancedLayout
          view="panel"
          rail={templateRailStub().rail}
          navigationOpen={false}
          desktopActivityOpen={dock}
          mobileActivityOpen={false}
          onNavigationOpenChange={() => undefined}
          onDesktopActivityOpenChange={() => undefined}
          onMobileActivityOpenChange={() => undefined}
          slots={{
            header: (options) => (
              <TopBar {...options} view={TAB_ID} onShowSessions={() => undefined} onShowActivity={() => undefined} />
            ),
            notices: null,
            content: <Canvas cue={!dock} sheet={sheet} />,
            composer: null,
            controls: null,
            activity: (
              <ActivityDock
                onClose={() => undefined}
                onOpenContent={() => undefined}
                conversation={dock ? <ConversationBody /> : undefined}
              />
            ),
          }}
        />
      </StoryFrame>
    </div>
  );
}

/** Render at 1280×800: the conversation is the dock's second face beside the canvas. */
export const Authoring = { tags: ['mockup'], render: () => <AuthoringStory dock /> };
/** Render at 1280×800: dock closed, the cue at the canvas's bottom right and the Activity strip at the edge. */
export const AuthoringDockClosed = { tags: ['mockup'], render: () => <AuthoringStory dock={false} /> };
/** Render at 900×800: below Advanced's 1024px dock breakpoint the cue opens a sheet over the lower canvas. */
export const AuthoringSheet = { tags: ['mockup'], render: () => <AuthoringStory dock={false} sheet /> };

/* Phase E: the real Advanced conversation over a paged window, and its catch-up cue. */

const pagedTurn = (index: number): TimelineEntry[] => {
  const turnId = 'paged-turn-' + String(index);
  const call = (name: string): TimelineEntry => ({
    kind: 'tool',
    id: turnId + ':' + name,
    turnId,
    toolCallId: turnId + ':' + name,
    name,
    args: {},
    argSummary: 'src/bridge/part' + String(index) + '.ts',
    result: null,
    output: 'Checked part ' + String(index) + '.',
    isError: false,
    running: false,
  });
  return [
    {
      kind: 'user',
      id: turnId + ':ask',
      turnId,
      text: 'Check bridge part ' + String(index) + ' and say what changed.',
    },
    call('grep'),
    call('read'),
    {
      kind: 'assistant',
      id: turnId + ':reply',
      turnId,
      text: 'Part ' + String(index) + ' keeps its exports. Nothing downstream changed, and its checks pass.',
      thinking: '',
      streaming: false,
    },
  ];
};

/** Scrolls the transcript to its top once laid out, then lands a new turn below the reader. */
function ReaderScrolledUp({ children }: { children: ReactNode }) {
  useEffect(() => {
    const timer = setTimeout(() => {
      const scroller = document.querySelector<HTMLElement>('[data-testid="timeline"]');
      if (scroller === null) return;
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll'));
      setTimeout(() => {
        sessionStoreFor(STORY_SESSION_ID).setState((state) => ({
          ...state,
          entries: [...state.entries, ...pagedTurn(9)],
        }));
      }, 100);
    }, 150);
    return () => clearTimeout(timer);
  }, []);
  return children;
}

function PagedStory({ scheme, catchUp = false }: { scheme: 'light' | 'dark'; catchUp?: boolean }) {
  seedSettingsStory();
  seedConversationStory({ settled: true });
  sessionStoreFor(STORY_SESSION_ID).setState((state) => ({
    ...state,
    entries: [1, 2, 3, 4, 5, 6, 7, 8].flatMap(pagedTurn),
  }));
  setPagedHistory(STORY_SESSION_ID, {
    canPage: true,
    older: { hasMore: true, loading: false, error: null, offline: false },
  });
  const view = (
    <div style={storyTheme(scheme)} className="h-screen w-screen">
      <StoryFrame path={'/session/' + STORY_SESSION_ID} className="h-full w-full min-w-0 bg-po-bg">
        <AdvancedConversation />
      </StoryFrame>
    </div>
  );
  return catchUp ? <ReaderScrolledUp>{view}</ReaderScrolledUp> : view;
}

/** Render at 1280x800 and 390x844: "Load earlier" above a scrolled-back window in the 960px column. */
export const PagedHistory = { tags: ['mockup'], render: () => <PagedStory scheme="light" /> };
export const PagedHistoryDark = { tags: ['mockup'], render: () => <PagedStory scheme="dark" /> };
/** Scrolled up, then a new turn lands: the divider and the "1 new message" cue. */
export const CatchUp = { tags: ['mockup'], render: () => <PagedStory scheme="light" catchUp /> };
export const CatchUpDark = { tags: ['mockup'], render: () => <PagedStory scheme="dark" catchUp /> };
