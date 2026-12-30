import { defineFill } from '@agimon-ai/po-core/web';

import { STORY_CANVAS_TYPE } from '../../../../../constants/storyCanvas';
import type { CanvasNodeTypeContribution } from '../../../../../types/infiniteCanvas';
import { StoryCanvasCard } from '../_components/StoryCanvasCard';

/** Fills slot `infinite-canvas.node-type`: story cards on a board render the live story, or its saved capture. */
export default defineFill({
  slot: 'infinite-canvas.node-type',
  id: 'style-system',
  data: {
    version: 1,
    type: STORY_CANVAS_TYPE,
    label: 'Story',
    render: StoryCanvasCard,
  } satisfies CanvasNodeTypeContribution,
});
