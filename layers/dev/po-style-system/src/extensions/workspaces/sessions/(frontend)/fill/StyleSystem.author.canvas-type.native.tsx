import { defineFill } from '@agimon-ai/po-core/native';

import { STORY_CANVAS_TYPE, STORY_PATH_PATTERN } from '../../../../../constants/storyCanvas';
import type { AuthorCanvasTypeContribution } from '../../../../../types/authorCanvas';
import { StoryPreviewPanel } from '../_components/StoryPreviewPanel.native';

/** Fills slot `author.canvas-type` on the phone: the same story canvas as the web, in the native preview panel. */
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
