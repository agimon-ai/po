import { remoteView, seedRemoteStory } from '../../_components/Remote.fixture';
import { StoryFrame } from '../../_components/Story.fixture';
import { RemoteControlSettings } from './RemoteControlSettings';

const meta = { title: 'Web/RemoteControlSettings', component: RemoteControlSettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <RemoteControlSettings />
      </StoryFrame>
    );
  },
};

/** A save failed after the page loaded: the error stays visible above the settings. */
export const SaveError = {
  render: () => {
    seedRemoteStory({ error: 'Po could not save the connection method. Try again.' });
    return (
      <StoryFrame>
        <RemoteControlSettings />
      </StoryFrame>
    );
  },
};

/** LAN HTTPS is set when Po starts, so the connection method is read-only. */
export const LanLocked = {
  render: () => {
    seedRemoteStory({ view: { ...remoteView, transport: 'lan' } });
    return (
      <StoryFrame>
        <RemoteControlSettings />
      </StoryFrame>
    );
  },
};
