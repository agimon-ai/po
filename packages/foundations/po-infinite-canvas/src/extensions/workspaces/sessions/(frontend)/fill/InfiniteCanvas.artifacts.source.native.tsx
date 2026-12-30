import { defineFill, t } from '@agimon-ai/po-core/native';
import { BoxIcon } from '@agimon-ai/po-native-components';

import { CANVAS_FILE_SUFFIX } from '../../../../../constants/infiniteCanvas';
import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { CanvasBoardsPanelNative, NewCanvasActionNative } from '../_components/CanvasBoardsSource.native';

/**
 * The native Artifacts sheet's Infinite canvas section: every `*.canvas.json` in the session's
 * artifact and temporary folders, plus the repository's boards and a New canvas button.
 */
export default defineFill({
  slot: 'artifacts.source',
  id: 'infinite-canvas',
  data: {
    version: 1,
    get label() {
      return t('infiniteCanvas.ui.infiniteCanvas', 'Infinite canvas');
    },
    icon: BoxIcon,
    folders: [],
    match: (path: string) => path.endsWith(CANVAS_FILE_SUFFIX),
    temporary: true,
    panel: CanvasBoardsPanelNative,
    action: NewCanvasActionNative,
  } satisfies ArtifactSourceContribution,
});
