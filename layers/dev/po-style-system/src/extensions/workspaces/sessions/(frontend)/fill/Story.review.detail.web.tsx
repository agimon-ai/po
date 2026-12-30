import { defineFill } from '@agimon-ai/po-core/web';

import type { ReviewDetailFill } from '../../../../../types/reviewDetail';
import { StoryReviewDetail } from '../_components/StoryReviewDetail';

/** Fills slot `review.detail`: shows story captures and findings for matched fingerprints in the Review tab. */
export default defineFill({
  slot: 'review.detail',
  id: 'story',
  data: {
    version: 1,
    reviewerId: 'story',
    component: StoryReviewDetail,
  } satisfies ReviewDetailFill,
});
