import { remoteView, seedRemoteStory } from './Remote.fixture';
import { RemoteAccessOptions } from './RemoteAccessOptions';
import { StoryFrame } from './Story.fixture';

const meta = { title: 'Web/Remote/RemoteAccessOptions', component: RemoteAccessOptions, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <RemoteAccessOptions />
      </StoryFrame>
    );
  },
};
export const DisabledLimits = {
  render: () => {
    seedRemoteStory({
      view: {
        ...remoteView,
        devices: [],
        settings: {
          ...remoteView.settings,
          autoCloseEnabled: false,
          sessionExpiryEnabled: false,
        },
      },
    });
    return (
      <StoryFrame>
        <RemoteAccessOptions />
      </StoryFrame>
    );
  },
};
