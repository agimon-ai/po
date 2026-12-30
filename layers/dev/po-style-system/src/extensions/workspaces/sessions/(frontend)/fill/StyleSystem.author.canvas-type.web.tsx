import { defineFill } from '@agimon-ai/po-core/web';

import { STORY_CANVAS_TYPE, STORY_PATH_PATTERN } from '../../../../../constants/storyCanvas';
import type { AuthorCanvasTypeContribution } from '../../../../../types/authorCanvas';
import { StoryPreviewPanel } from '../_components/StoryPreviewPanel';

/** Fills slot `author.canvas-type`: story files open as their live built preview, matched like the server registration. */
export default defineFill({
  slot: 'author.canvas-type',
  id: 'style-system',
  data: {
    version: 1,
    type: STORY_CANVAS_TYPE,
    match: (path: string) => STORY_PATH_PATTERN.test(path),
    tools: [],
    panel: StoryPreviewPanel,
  } satisfies AuthorCanvasTypeContribution,
});
