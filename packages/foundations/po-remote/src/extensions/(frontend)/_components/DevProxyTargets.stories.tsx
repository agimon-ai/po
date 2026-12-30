import { DevProxyTargets } from './DevProxyTargets';
import { seedRemoteStory } from './Remote.fixture';
import { StoryFrame } from './Story.fixture';

const meta = { title: 'Web/Remote/DevProxyTargets', component: DevProxyTargets, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <DevProxyTargets />
      </StoryFrame>
    );
  },
};
export const PairedDevice = {
  render: () => {
    seedRemoteStory({}, { canRegister: false });
    return (
      <StoryFrame>
        <DevProxyTargets />
      </StoryFrame>
    );
  },
};
export const Empty = {
  render: () => {
    seedRemoteStory({}, { targets: [] });
    return (
      <StoryFrame>
        <DevProxyTargets />
      </StoryFrame>
    );
  },
};
