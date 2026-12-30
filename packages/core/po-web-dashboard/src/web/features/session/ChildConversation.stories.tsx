import type { ChildConversationSpec } from '@agimon-ai/po-core/web';

import { StoryFrame, storyTheme, STORY_SESSION_ID } from '../../components/Story.fixture';
import { initialSessionState } from '../../lib/sessionModel';
import { sessionStoreFor, setSessionStreamed } from '../../stores/sessionStore';
import { threadStoreKey, resetThreads } from '../../stores/threadStore';
import { ChildConversation } from './ChildConversation';
import { QuietTurn } from './quiet/QuietTurn';
import { seedConversationStory, storyEntries, storyTool } from './session.fixture';

export default {
  title: 'Web/Session/ChildConversation',
  component: ChildConversation,
  tags: ['style-system', 'mockup'],
};
function preview(quiet = true, readOnly = false, narrow = false, dark = false) {
  seedConversationStory();
  resetThreads();
  const threadId = 'run-8g21';
  const key = threadStoreKey(STORY_SESSION_ID, threadId);
  sessionStoreFor(key).setState(() => ({
    ...initialSessionState,
    entries: [
      ...storyEntries,
      { ...storyTool, id: 'failed', toolCallId: 'failed', isError: true, output: 'Preview unavailable' },
      {
        ...storyTool,
        id: 'question',
        name: 'ask_user_question',
        toolCallId: 'question',
        result: { content: [], details: { id: 'shared-question' } },
      },
    ],
  }));
  setSessionStreamed(key, true);
  const spec: ChildConversationSpec = {
    source: { kind: 'thread', threadId },
    identity: { name: 'Review component stories', shortId: '#8g21', role: 'Assistant' },
    status: { tone: 'running', label: 'Running' },
    menu: [
      {
        id: 'stop',
        label: 'Stop',
        tone: 'danger',
        confirm: { title: 'Stop this run?', description: 'This ends the review.', confirmLabel: 'Stop' },
        onPress: () => {},
      },
    ],
    ...(readOnly
      ? { readOnly: { reason: 'Read-only' } }
      : {
          steer: {
            draftTarget: { kind: 'team-run', hostId: 'local', key: threadId },
            placeholder: 'Guide review #8g21',
            send: async () => ({ status: 'unconfirmed', notice: 'Delivery could not be confirmed.' }),
          },
        }),
  };
  return (
    <div
      style={storyTheme(dark ? 'dark' : 'light')}
      key={JSON.stringify([quiet, readOnly, narrow, dark])}
      className="h-screen w-screen bg-po-bg text-po-hi"
    >
      <StoryFrame path={'/session/' + STORY_SESSION_ID} className="flex h-screen min-w-0 flex-col bg-po-bg">
        <div className={narrow ? 'flex min-h-0 w-[390px] max-w-full flex-1' : 'flex min-h-0 flex-1'}>
          <ChildConversation
            ownerSessionId={STORY_SESSION_ID}
            spec={spec}
            variant={quiet ? 'quiet' : 'classic'}
            renderTurn={quiet ? QuietTurn : undefined}
            showThinking={!quiet}
            watch={() => () => {}}
          />
        </div>
      </StoryFrame>
    </div>
  );
}
export const Playground = { render: () => preview() };
export const TeamReadOnlyViewer = { render: () => preview(true, true) };
export const Classic = { render: () => preview(false) };
export const Narrow = { render: () => preview(true, false, true) };

export const Dark = { render: () => preview(true, false, false, true) };
