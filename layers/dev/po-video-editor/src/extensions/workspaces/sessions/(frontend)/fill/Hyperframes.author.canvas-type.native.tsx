import { defineFill } from '@agimon-ai/po-core/native';

import { HYPERFRAMES_CANVAS_TYPE, HYPERFRAMES_SUFFIX } from '../../../../../constants/videoEditor';
import { VideoProjectPanelNative } from './_components/VideoProjectPanel.native';

/**
 * Author's `author.canvas-type` contribution on the phone for `.hyperframes.html` files.
 * Manages assets and MP4 renders remotely while noting live preview runs on the host desktop.
 */
export default defineFill({
  slot: 'author.canvas-type',
  id: 'hyperframes',
  data: {
    version: 1,
    type: HYPERFRAMES_CANVAS_TYPE,
    match: (path: string) => path.toLowerCase().endsWith(HYPERFRAMES_SUFFIX),
    tools: [],
    panel: VideoProjectPanelNative,
  },
});
