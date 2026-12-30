import { defineSessionStore } from '@agimon-ai/po-core/web';

import { storyReview } from '../../../../../../generated/client';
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
} = createStoryReviewStore(defineSessionStore(initialReviews), storyReview, (bytes) => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
});
