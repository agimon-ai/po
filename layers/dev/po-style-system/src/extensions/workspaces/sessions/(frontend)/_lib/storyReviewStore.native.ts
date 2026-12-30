import { defineSessionStore, encodeBase64 } from '@agimon-ai/po-core/native';

import { storyReview } from '../../../../../../generated/client.native';
import { createStoryReviewStore, initialReviews } from './storyReviewApi';

export type { StoryReviewDetail } from '../../../../../types/storyReviewApi';

export const {
  storyReviewChannel,
  useStoryReviews,
  readStoryFrame,
  readStoryReview,
  requestStoryReview,
  disposeStoryFinding,
  rerunStoryReview,
} = createStoryReviewStore(defineSessionStore(initialReviews), storyReview, encodeBase64);
