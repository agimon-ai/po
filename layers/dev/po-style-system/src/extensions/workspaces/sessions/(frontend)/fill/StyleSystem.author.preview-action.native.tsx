import { t } from '@agimon-ai/po-core/native';
import { defineFill } from '@agimon-ai/po-core/native';

import { storyPreviewTab } from '../_components/StoryPreviewLauncher.native';

export default defineFill({
  slot: 'author.preview-action',
  id: 'style-system',
  data: {
    version: 1 as const,
    get label() {
      return t('styleSystem.ui.preview', 'Preview');
    },
    get detail() {
      return t(
        'styleSystem.ui.buildInspectRefreshAndSendSourceTargeted',
        'Build, inspect, refresh, and send source-targeted visual feedback.',
      );
    },
    createTab: ({ source }: { source?: { path: string; hasUnsavedChanges: boolean } }) =>
      storyPreviewTab(source === undefined ? undefined : { source }),
  },
});
