import { StoryFrame } from '../../components/Story.fixture.tsx';
import { PresetSettings } from './PresetSettings.tsx';
import { seedSettingsStory } from './settings.fixture.ts';

const meta = { title: 'Web/PresetSettings', component: PresetSettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <PresetSettings />
      </StoryFrame>
    );
  },
};

export const Empty = {
  render: () => {
    seedSettingsStory({ 'GET /api/settings/presets': { defaultPreset: 'copilot', presets: [], alwaysIncluded: [] } });
    return (
      <StoryFrame>
        <PresetSettings />
      </StoryFrame>
    );
  },
};

export const Unavailable = {
  render: () => {
    seedSettingsStory({
      'GET /api/settings/presets': Response.json({ error: 'Presets could not be read.' }, { status: 503 }),
    });
    return (
      <StoryFrame>
        <PresetSettings />
      </StoryFrame>
    );
  },
};
