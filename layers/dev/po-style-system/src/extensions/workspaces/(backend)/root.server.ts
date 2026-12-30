import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createStoryReviewRubric, STORY_REVIEW_RUBRIC_CONTRACT } from '../../../services/storyReviewRubric';
import { makeWorkspaceEngine, WorkspaceEngine } from '../../../services/workspaceEngine';

export default defineRoot(Effect.void, {
  exclusive: false,
  services: [
    defineService(WorkspaceEngine, makeWorkspaceEngine),
    defineService(STORY_REVIEW_RUBRIC_CONTRACT, Effect.sync(createStoryReviewRubric)),
  ],
});
