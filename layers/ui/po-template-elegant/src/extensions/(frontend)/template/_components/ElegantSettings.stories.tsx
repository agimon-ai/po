import { StoryFrame, seedSettingsStory } from '@agimon-ai/po-web-dashboard/testing';

import { ElegantSettings } from './ElegantSettings';

const meta = { title: 'Templates/Elegant/Settings', component: ElegantSettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  args: { path: '/settings/appearance' },
  render: ({ path }: { path: string }) => {
    seedSettingsStory();
    return (
      <StoryFrame key={path} path={path} className="h-screen w-screen min-w-0 bg-po-bg">
        <ElegantSettings />
      </StoryFrame>
    );
  },
};

export const Providers = { ...Playground, args: { path: '/settings/providers' } };
export const Repository = { ...Playground, args: { path: '/settings/repositories?workspace=story-workspace' } };
