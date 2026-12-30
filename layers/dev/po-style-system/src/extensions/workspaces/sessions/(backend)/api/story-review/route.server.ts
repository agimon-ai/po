import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { STORY_REVIEW_SESSION_CONTRACT } from '../../../../../../services/storyReview/session';
import { createStoryReviewApi } from '../../../../../../services/storyReviewApi';
import sessionRoot from '../../root.server';

export default defineRoute(
  Effect.map(sessionRoot.tag, ({ scope }) => createStoryReviewApi(() => scope.resolve(STORY_REVIEW_SESSION_CONTRACT))),
);
