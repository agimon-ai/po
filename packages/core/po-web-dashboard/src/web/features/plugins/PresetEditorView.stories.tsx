import type { ComponentProps } from 'react';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { WORKSPACE_SCOPE, themeStyle } from './plugins.fixture';
import type { BlockedPresetChange } from './PresetEditorView';
import { PresetStory } from './PresetsTarget.fixture';
/**
 * Target for the Presets tab of the Plugins page: named groups of plugins on Studio Mac, or for the
 * sample-site workspace, where Everyday is the workspace's own and Research comes from the host.
 */
const meta = { title: 'Web/Plugins/Presets', tags: ['style-system', 'mockup'] };
export default meta;

const BLOCKED: BlockedPresetChange = {
  action: 'delete',
  preset: 'Research',
  references: ['Default for the po-notes workspace', 'Default for the field-notes workspace'],
};

function Target({ narrow, ...props }: ComponentProps<typeof PresetStory> & { narrow?: boolean }) {
  const { dark } = props;
  return (
    <div style={themeStyle(dark ? 'dark' : 'light')} className="min-h-screen w-screen bg-po-bg font-sans text-po-text">
      <StoryFrame
        className={
          narrow
            ? 'mx-auto min-h-screen w-screen max-w-sm bg-po-bg p-4'
            : 'mx-auto min-h-screen w-screen max-w-6xl bg-po-bg p-6'
        }
      >
        <PresetStory {...props} />{' '}
      </StoryFrame>
    </div>
  );
}

export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target dark /> };
export const Narrow = { render: () => <Target narrow /> };
export const WorkspaceOverride = { render: () => <Target scope={WORKSPACE_SCOPE} /> };
export const WorkspaceWithNoPresets = { render: () => <Target scope={WORKSPACE_SCOPE} presets={[]} /> };
export const NewPreset = {
  render: () => <Target draft={{ name: 'Writing', error: 'You already have a preset called Writing.' }} />,
};
export const Rename = { render: () => <Target draft={{ name: 'Deep research', renaming: 'Research' }} /> };
export const DeleteConfirm = { render: () => <Target deleting="Research" /> };
export const DeleteBlocked = { render: () => <Target blocked={BLOCKED} /> };
export const ChangedElsewhere = { render: () => <Target conflict /> };
export const Loading = { render: () => <Target status="loading" /> };
export const LoadFailed = { render: () => <Target status="error" /> };
export const Highlighted = { render: () => <Target highlightedPreset="Research" /> };
