import { defineFill } from '@agimon-ai/po-core/native';

import { CANVAS_FILE_SUFFIX, INFINITE_CANVAS_TYPE } from '../../../../../constants/infiniteCanvas';
import { CanvasBoard } from '../_components/CanvasBoard.native';

/**
 * Author's `author.canvas-type` contribution on the phone, typed by duck type because a plugin cannot import
 * po-author. Native Author hands a matching path's tab to `panel` (AuthorDocumentPanel.native.tsx), so
 * `*.canvas.json` files open as the relationship board.
 */
export default defineFill({
  slot: 'author.canvas-type',
  id: 'infinite-canvas',
  data: {
    version: 1,
    type: INFINITE_CANVAS_TYPE,
    match: (path: string) => path.endsWith(CANVAS_FILE_SUFFIX),
    tools: [],
    panel: CanvasBoard,
  },
});
