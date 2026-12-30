/*
 * The conversation beside a file canvas: the real ConversationAside around a stand-in canvas, holding the real
 * DockConversation (dense transcript, About line, quiet composer) over seeded stores. Narrow states render at
 * 390x844. `mockup` stays until a web-dashboard baseline is approved.
 */
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { FileIcon } from '@agimon-ai/po-web-components';
import { useEffect, useRef } from 'react';

import { ConversationAside } from '../../components/ConversationAside.tsx';
import { StoryFrame, STORY_SESSION_ID, storyTheme } from '../../components/Story.fixture.tsx';
import { installSessionWebPlugins } from '../../lib/pluginRegistry.ts';
import { sessionsStore } from '../../stores/sessionsStore.ts';
import { Composer } from './Composer.tsx';
import { DockConversation } from './DockConversation.tsx';
import { seedConversationStory, storyEntries } from './session.fixture.ts';

const FILE = 'project-brief.md';
const TAB_ID = 'po-author-document-brief';
const ASK_TOOL = 'ask_user_question';

/** Opens the sheet the way a person does, by pressing the cue, so the open state stays the component's own. */
function PressCue() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    ref.current?.parentElement?.querySelector<HTMLButtonElement>('[data-testid="ask-po"]')?.click();
  }, []);
  return <span ref={ref} hidden />;
}

/** Stand-in for po-author's document panel: its header, the page, and its footer line. */
function Canvas() {
  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-po-border-soft px-5">
        <FileIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
        <span className="min-w-0 flex-1 truncate text-base font-medium text-po-hi">{FILE}</span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 max-md:px-3 max-md:py-3">
        <article className="mx-auto flex max-w-3xl flex-col gap-4 rounded-lg border border-po-border-soft bg-po-panel px-10 py-8 text-lg leading-relaxed text-po-text max-md:px-4 max-md:py-4">
          <h1 className="text-2xl font-semibold text-po-hi">Project brief</h1>
          <p>The current sign-up asks for the same details twice, and most people stop at the second step.</p>
          <p>This brief covers the first release: one sign-up step and files that follow the person.</p>
        </article>
      </div>
      <footer className="flex h-11 shrink-0 items-center gap-2 border-t border-po-border-soft px-5 text-sm text-po-dim">
        Markdown · 104 lines
      </footer>
    </section>
  );
}

function Aside({
  scheme = 'dark',
  narrow = false,
  open = false,
  asking = false,
}: {
  scheme?: 'light' | 'dark';
  narrow?: boolean;
  open?: boolean;
  /** Po waits on a question a tool owns, so the cue turns rose. */
  asking?: boolean;
}) {
  seedConversationStory(
    asking
      ? {
          entries: [
            ...storyEntries,
            {
              kind: 'tool',
              id: 'tool-ask',
              toolCallId: 'call-ask',
              name: ASK_TOOL,
              args: {},
              argSummary: '',
              result: null,
              output: '',
              isError: false,
              running: true,
            },
          ],
          dialog: {
            id: 'story-question',
            method: 'select',
            title: 'Cut Background to two lines?',
            message: '',
            options: ['Yes', 'No'],
            placeholder: '',
            prefill: '',
          },
        }
      : {},
  );
  sessionsStore.setState((state) => {
    const meta = state.byId[STORY_SESSION_ID]!;
    return { ...state, byId: { ...state.byId, [STORY_SESSION_ID]: { ...meta, canInteract: true } } };
  });
  if (asking) {
    installSessionWebPlugins(STORY_SESSION_ID, [
      defineWebPlugin({
        id: 'story-ask',
        toolRenderers: [{ tools: [ASK_TOOL], message: () => null, prompt: { component: () => null } }],
      }),
    ]);
  }
  return (
    <div style={storyTheme(scheme)} className="h-screen w-screen">
      <StoryFrame path={`/session/${STORY_SESSION_ID}/${TAB_ID}`} className="flex h-full w-full min-w-0 bg-po-bg">
        <ConversationAside
          narrow={narrow}
          conversationShown={false}
          onOpenRail={() => undefined}
          conversation={<DockConversation label={FILE} composer={<Composer quiet />} />}
        >
          <Canvas />
          {open ? <PressCue /> : null}
        </ConversationAside>
      </StoryFrame>
    </div>
  );
}

const meta = {
  title: 'Web/Session/DockConversation',
  component: DockConversation,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** Wide, rail not showing the conversation: the cue waits at the canvas's bottom right. */
export const Wide = { render: () => <Aside /> };
export const WideLight = { render: () => <Aside scheme="light" /> };
/** Po waits on a question while the conversation is off screen: the cue turns rose. */
export const Asking = { render: () => <Aside asking /> };
export const AskingLight = { render: () => <Aside asking scheme="light" /> };
/** Phone width, render at 390x844: the same cue, which opens a sheet instead of the rail. */
export const Narrow = { render: () => <Aside narrow /> };
export const NarrowLight = { render: () => <Aside narrow scheme="light" /> };
/** The cue opened the sheet: the file stays in view above, the conversation and composer below. */
export const NarrowOpen = { render: () => <Aside narrow open /> };
export const NarrowOpenLight = { render: () => <Aside narrow open scheme="light" /> };
