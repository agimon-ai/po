import { t } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';

import type { StoryPreviewSeed } from '../../../../../types/previewApi';
import { StoryPreviewPanel } from './StoryPreviewPanel.native';

function sourceKey(path: string): string {
  let hash = 2_166_136_261;
  for (const character of path) hash = Math.imul(hash ^ character.codePointAt(0)!, 16_777_619);
  return (hash >>> 0).toString(36);
}

export function storyPreviewTab(seed?: StoryPreviewSeed): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  const sourcePath = seed?.source?.path;
  return {
    id: sourcePath === undefined ? 'style-system-story-preview' : `style-system-story-preview-${sourceKey(sourcePath)}`,
    get label() {
      // The story file name says which story this tab holds; a bare tab keeps the generic name.
      const name = (sourcePath ?? seed?.storyPath)
        ?.split('/')
        .pop()
        ?.replace(/\.stories\.[jt]sx?$/, '');
      return name || t('styleSystem.ui.storyPreview', 'Story preview');
    },
    panel: (props) => <StoryPreviewPanel {...props} seed={seed} />,
    retainComposer: true,
  };
}
