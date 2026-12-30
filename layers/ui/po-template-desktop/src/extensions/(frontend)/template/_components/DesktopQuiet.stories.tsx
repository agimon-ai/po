import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { Markdown } from '@agimon-ai/po-web-components';
import {
  installWebPlugins,
  sessionStoreFor,
  sessionsStore,
  type TimelineEntry,
  type ToolEntry,
} from '@agimon-ai/po-web-dashboard';
import {
  seedConversationStory,
  seedSettingsStory,
  STORY_SESSION_ID,
  StoryFrame,
  storyTheme,
} from '@agimon-ai/po-web-dashboard/testing';
import { responseActivityStoreFor } from '@agimon-ai/po-web-dashboard/views';
import { type ReactNode, useEffect } from 'react';

import { FocusedSession } from './DesktopSessionWindow';

/*
 * Design target (mockup): the focused Desktop session window, quiet like Elegant. Below 720px of window
 * width the Activity and Settings sheets open as modal sheets over the conversation instead of docking.
 * The window frame is a story stand-in; the session body, sheets and outputs are the real views.
 */
export const meta = {
  title: 'Templates/Desktop/Quiet session',
  component: FocusedSession,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;

const OUTPUT_TOOL = 'desktop_story_output';
const call = (turnId: string, id: string, name: string, argSummary: string): ToolEntry =>
  ({
    turnId,
    kind: 'tool',
    id,
    toolCallId: id,
    name,
    args: {},
    argSummary,
    result: null,
    output: 'Read 40 lines.',
    isError: false,
    running: false,
  }) as ToolEntry;

function turn(index: number, outputs = false): TimelineEntry[] {
  const turnId = 'desktop-turn-' + String(index);
  const tools = [
    call(turnId, turnId + ':grep', 'grep', 'bridgeService · src'),
    call(turnId, turnId + ':read', 'read', 'src/bridge/service.ts'),
    ...(outputs ? [{ ...call(turnId, turnId + ':out', OUTPUT_TOOL, ''), result: { content: [], details: null } }] : []),
  ];
  const entries: TimelineEntry[] = [
    {
      kind: 'user',
      id: turnId + ':ask',
      turnId,
      text: 'Simplify the bridge service exports and check everything works.',
    },
    ...tools,
    {
      kind: 'assistant',
      id: turnId + ':reply',
      turnId,
      text: 'The bridge service exports are simpler.\n\nExisting behavior is unchanged. All checks passed.',
      thinking: '',
      streaming: false,
    },
  ];
  return [
    ...entries,
    { kind: 'settled', id: 'settled:' + turnId, tools: tools.length, entryIds: entries.map((e) => e.id) },
  ];
}

const OUTPUT_PLUGIN = defineWebPlugin({
  id: 'desktop-story-outputs',
  toolRenderers: [
    {
      tools: [OUTPUT_TOOL],
      message: () => null,
      outputs: () => [
        {
          id: 'summary',
          title: 'Change summary',
          content: (
            <div className="p-4 text-base leading-relaxed text-po-text">
              <Markdown
                text={'### Bridge service\n\n- Simplified its public exports.\n- Preserved existing behavior.'}
              />
            </div>
          ),
        },
        {
          id: 'checks',
          title: 'Project checks',
          content: <p className="p-4 text-base text-po-green">All 4 checks passed</p>,
        },
      ],
    },
  ],
});

/** Clicks the composer's gear once laid out, since the window owns whether Settings is open. */
function SettingsOpened({ children }: { children: ReactNode }) {
  useEffect(() => {
    const timer = setTimeout(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="session-settings-open"]')?.click();
    }, 100);
    return () => clearTimeout(timer);
  }, []);
  return children;
}

type Sheet = 'none' | 'activity' | 'settings';

function QuietWindow({
  scheme = 'light',
  width = 360,
  sheet = 'none',
  outputs = false,
}: {
  scheme?: 'light' | 'dark';
  /** The window's own width; the screen stays wide, as a narrow desktop window sits on a large display. */
  width?: number;
  sheet?: Sheet;
  outputs?: boolean;
}) {
  seedSettingsStory();
  seedConversationStory({ settled: true });
  if (outputs) installWebPlugins([OUTPUT_PLUGIN]);
  sessionsStore.setState((value) => {
    const session = value.byId[STORY_SESSION_ID]!;
    return {
      ...value,
      byId: {
        ...value.byId,
        [STORY_SESSION_ID]: {
          ...session,
          canInteract: true,
          attach: 'attached',
          summary: { ...session.summary, name: 'Bridge service', phase: 'idle' },
        },
      },
    };
  });
  sessionStoreFor(STORY_SESSION_ID).setState((state) => ({
    ...state,
    settled: true,
    streaming: false,
    entries: [...turn(1), ...turn(2, outputs)],
  }));
  responseActivityStoreFor('desktop-quiet-story').setState(() =>
    sheet === 'activity' ? { sessionId: STORY_SESSION_ID, kind: 'run', entryId: 'desktop-turn-2:grep' } : null,
  );
  const body = (
    <div
      style={storyTheme(scheme)}
      className="flex h-screen w-screen items-start bg-po-deep p-6 font-sans text-po-text"
    >
      <StoryFrame path={'/session/' + STORY_SESSION_ID} className="h-full min-w-0">
        <section
          aria-label="Bridge service window"
          style={{ width }}
          className="flex h-full flex-col overflow-hidden rounded-lg border border-po-border-soft bg-po-bg shadow-lg"
        >
          <header className="flex h-10 shrink-0 items-center px-3 text-base font-semibold text-po-hi">
            <span className="truncate">Bridge service</span>
          </header>
          <FocusedSession
            activitySurfaceId="desktop-quiet-story"
            sessionId={STORY_SESSION_ID}
            tabId={undefined}
            focused
            windowedTabs=""
            onOpenInWindow={() => undefined}
            narrow={false}
            conversationShown={false}
            onAskPo={() => undefined}
          />
        </section>
      </StoryFrame>
    </div>
  );
  return sheet === 'settings' ? <SettingsOpened>{body}</SettingsOpened> : body;
}

/** Render at 1280x800: a 360px window, conversation only. */
export const Playground = { render: () => <QuietWindow /> };
export const Dark = { render: () => <QuietWindow scheme="dark" /> };
/** A 360px window: "View activity" opens the Activity sheet as a modal over the conversation. */
export const NarrowActivitySheet = { render: () => <QuietWindow sheet="activity" /> };
export const NarrowActivitySheetDark = { render: () => <QuietWindow scheme="dark" sheet="activity" /> };
/** A 360px window: the composer's gear opens Settings as a modal sheet, never a clipped dock. */
export const NarrowSettingsSheet = { render: () => <QuietWindow sheet="settings" /> };
export const NarrowSettingsSheetDark = { render: () => <QuietWindow scheme="dark" sheet="settings" /> };
/** A 960px window: the Activity sheet docks beside the conversation. */
export const WideActivitySheet = { render: () => <QuietWindow width={960} sheet="activity" /> };
export const WideActivitySheetDark = { render: () => <QuietWindow width={960} scheme="dark" sheet="activity" /> };
/** Response outputs under the reply in a 360px window. */
export const NarrowOutputs = { render: () => <QuietWindow outputs /> };
export const NarrowOutputsDark = { render: () => <QuietWindow scheme="dark" outputs /> };
