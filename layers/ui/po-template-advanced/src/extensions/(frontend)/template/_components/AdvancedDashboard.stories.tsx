import { StoryFrame, seedSettingsStory, seedConversationStory } from '@agimon-ai/po-web-dashboard/testing';

import { AdvancedDashboard } from './AdvancedDashboard';

const meta = { title: 'Templates/Advanced/Dashboard', component: AdvancedDashboard, tags: ['style-system'] };
export default meta;

/** A session route renders the conversation. */
export const Playground = {
  render: () => {
    seedSettingsStory();
    seedConversationStory();
    return (
      <StoryFrame path="/session/story-session" className="h-screen w-screen min-w-0 bg-po-bg">
        <AdvancedDashboard />
      </StoryFrame>
    );
  },
};

/** A settings route renders settings in the same frame. */
export const Settings = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame path="/settings/appearance" className="h-screen w-screen min-w-0 bg-po-bg">
        <AdvancedDashboard />
      </StoryFrame>
    );
  },
};
