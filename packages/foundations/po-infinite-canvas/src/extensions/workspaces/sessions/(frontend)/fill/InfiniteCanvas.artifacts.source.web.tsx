import { t } from '@agimon-ai/po-core/web';
import { defineFill } from '@agimon-ai/po-core/web';
import { ConnectorIcon } from '@agimon-ai/po-web-components';

import { CANVAS_FILE_SUFFIX } from '../../../../../constants/infiniteCanvas';
import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { CanvasBoardsPanel, NewCanvasAction } from '../_components/CanvasBoardsSource';

/**
 * The Artifacts face's Infinite canvas section: every `*.canvas.json` in the session's
 * artifact and temporary folders, wherever it sits, plus the repository's boards, and a New canvas button.
 */
export default defineFill({
  slot: 'artifacts.source',
  id: 'infinite-canvas',
  data: {
    version: 1,
    get label() {
      return t('infiniteCanvas.ui.infiniteCanvas', 'Infinite canvas');
    },
    icon: ConnectorIcon,
    folders: [],
    match: (path: string) => path.endsWith(CANVAS_FILE_SUFFIX),
    temporary: true,
    panel: CanvasBoardsPanel,
    action: NewCanvasAction,
  } satisfies ArtifactSourceContribution,
});
