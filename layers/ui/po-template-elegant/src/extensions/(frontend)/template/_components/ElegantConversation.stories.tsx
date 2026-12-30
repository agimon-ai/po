import { sessionsStore } from '@agimon-ai/po-web-dashboard';
import {
  STORY_SESSION_ID,
  StoryFrame,
  storyTheme,
  seedSettingsStory,
  seedConversationStory,
} from '@agimon-ai/po-web-dashboard/testing';
import { Composer, ComposerPortrait } from '@agimon-ai/po-web-dashboard/views';

import { ElegantConversation } from './ElegantConversation';
import face from './moth-face.png';

const meta = { title: 'Templates/Elegant/Conversation', component: ElegantConversation, tags: ['style-system'] };
export default meta;

/** Attached and interactive, as a live session is, so the composer and its settings gear render. */
function attachStorySession(): void {
  sessionsStore.setState((value) => {
    const session = value.byId[STORY_SESSION_ID]!;
    return {
      ...value,
      byId: { ...value.byId, [STORY_SESSION_ID]: { ...session, canInteract: true, attach: 'attached' } },
    };
  });
}

export const Playground = {
  render: () => {
    seedSettingsStory();
    seedConversationStory({}, { draft: 'Review the mobile layout next.' });
    attachStorySession();
    return (
      <StoryFrame path="/session/story-session" className="h-screen w-screen min-w-0 bg-po-bg">
        <ElegantConversation />
      </StoryFrame>
    );
  },
};

export const Empty = {
  render: () => {
    seedSettingsStory();
    seedConversationStory({ entries: [] });
    attachStorySession();
    return (
      <StoryFrame path="/session/story-session" className="h-screen w-screen min-w-0 bg-po-bg">
        <ElegantConversation />
      </StoryFrame>
    );
  },
};

export const ComposerWorking = {
  render: () => {
    seedSettingsStory();
    seedConversationStory({ streaming: true, lifecycle: null });
    attachStorySession();
    return (
      <StoryFrame path="/session/story-session" className="w-screen">
        <div className="bg-po-bg p-4" style={storyTheme('dark')}>
          <Composer quiet destinationPortrait={(embedded) => <ComposerPortrait embedded={embedded} icon={face} />} />
        </div>
      </StoryFrame>
    );
  },
};
