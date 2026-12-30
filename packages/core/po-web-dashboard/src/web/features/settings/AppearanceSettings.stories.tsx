import { StoryFrame } from '../../components/Story.fixture.tsx';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { seedSettingsStory } from './settings.fixture.ts';

const meta = { title: 'Web/AppearanceSettings', component: AppearanceSettings, tags: ['style-system'] };
export default meta;

// The grids answer their section's width (a container query), so the frame needs a definite one.
const CONTAINER_FRAME = 'mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6';

export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame className={CONTAINER_FRAME}>
        <AppearanceSettings />
      </StoryFrame>
    );
  },
};
