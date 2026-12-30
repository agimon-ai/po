/*
 * The desktop menu bar quick chat at its 400x560 window size: the session switcher, the dense transcript and the
 * quiet composer over seeded stores. Approved baseline: .build/style-review/quick-chat/approved-20261127.
 */
import { StoryFrame, STORY_SESSION_ID, storyTheme } from '../../components/Story.fixture.tsx';
import { type SessionMeta, sessionsStore } from '../../stores/sessionsStore.ts';
import { QuickChat } from './QuickChat.tsx';
import { seedConversationStory } from './session.fixture.ts';

const NOW = '2026-09-01T10:00:00.000Z';

function other(id: string, name: string, summary: Partial<SessionMeta['summary']>): [string, SessionMeta] {
  const base = sessionsStore.state.byId[STORY_SESSION_ID]!;
  return [id, { ...base, summary: { ...base.summary, id, name, ...summary } }];
}

function Quick({
  scheme = 'dark',
  empty = false,
  approval = false,
}: {
  scheme?: 'light' | 'dark';
  empty?: boolean;
  approval?: boolean;
}) {
  seedConversationStory();
  const sessions = [
    other('story-running', 'Fix the sign-up form', { phase: 'turn', phaseSince: NOW }),
    other('story-waiting', 'Plan the release notes', { awaitingInput: true }),
  ];
  sessionsStore.setState((state) => ({
    ...state,
    order: [STORY_SESSION_ID, ...sessions.map(([id]) => id)],
    byId: {
      ...state.byId,
      [STORY_SESSION_ID]: {
        ...state.byId[STORY_SESSION_ID]!,
        canInteract: true,
        summary: { ...state.byId[STORY_SESSION_ID]!.summary, pendingApprovalCount: approval ? 1 : 0 },
      },
      ...Object.fromEntries(sessions),
    },
  }));
  return (
    <div style={storyTheme(scheme)} className="h-[560px] w-[400px]">
      <StoryFrame className="h-full w-full bg-po-bg">
        <QuickChat
          sessions={empty ? [] : [STORY_SESSION_ID, ...sessions.map(([id]) => id)]}
          selectedId={empty ? null : STORY_SESSION_ID}
          onSelect={() => undefined}
          onOpenPo={() => undefined}
        />
      </StoryFrame>
    </div>
  );
}

const meta = {
  title: 'Web/Session/QuickChat',
  component: QuickChat,
  tags: ['style-system'],
};
export default meta;

/** Render at 400x560: the most recent session open, with two more working or waiting in the switcher. */
export const Playground = { render: () => <Quick /> };
export const Light = { render: () => <Quick scheme="light" /> };
/** Nothing is working and nothing moved in the last 15 minutes. */
export const Empty = { render: () => <Quick empty /> };
export const EmptyLight = { render: () => <Quick empty scheme="light" /> };
/** The agent asked for an approval: the popup says so and points to the full window, where the card lives. */
export const AwaitingApproval = { render: () => <Quick approval /> };
export const AwaitingApprovalLight = { render: () => <Quick approval scheme="light" /> };
