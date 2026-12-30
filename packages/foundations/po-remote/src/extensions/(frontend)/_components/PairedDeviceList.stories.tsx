import { PairedDeviceList } from './PairedDeviceList';
import { remoteView, seedRemoteStory } from './Remote.fixture';
import { StoryFrame } from './Story.fixture';

const meta = { title: 'Web/Remote/PairedDeviceList', component: PairedDeviceList, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedRemoteStory({
      view: {
        ...remoteView,
        devices: [
          ...remoteView.devices,
          {
            id: 'story-self',
            label: 'This browser',
            userAgent: 'Example desktop browser',
            self: true,
            createdAt: '2026-09-01T10:00:00.000Z',
            lastSeenAt: '2026-09-01T10:00:00.000Z',
          },
        ],
      },
    });
    return (
      <StoryFrame>
        <PairedDeviceList />
      </StoryFrame>
    );
  },
};
