import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { CANVAS_FILE_SUFFIX, INFINITE_CANVAS_TYPE } from '../../../../../constants/infiniteCanvas';
import { CanvasBoardPanel } from '../_components/CanvasBoardPanel';

/**
 * Author's `author.canvas-type` contribution, typed by duck type because a web
 * plugin cannot import po-author: `*.canvas.json` files open as the board. The
 * board takes comments on itself, so Author's dock tab stays hidden on it.
 */
function InfiniteCanvasPanel(props: WebPluginSlotProps & { source: { path: string } }) {
  return <CanvasBoardPanel {...props} />;
}

export default defineFill({
  slot: 'author.canvas-type',
  id: 'infinite-canvas',
  data: {
    version: 1,
    type: INFINITE_CANVAS_TYPE,
    match: (path: string) => path.endsWith(CANVAS_FILE_SUFFIX),
    tools: [],
    panel: InfiniteCanvasPanel,
    authorDock: false,
  },
});
