import { defineFill } from '@agimon-ai/po-core/native';

import type { ReviewDetailFill } from '../../../../../types/reviewDetail';
import { StoryReviewDetail } from '../_components/StoryReviewDetail.native';

/** Fills slot `review.detail` on native: shows story captures and findings for matched fingerprints in the Review tab. */
export default defineFill({
  slot: 'review.detail',
  id: 'story',
  data: {
    version: 1,
    reviewerId: 'story',
    component: StoryReviewDetail,
  } satisfies ReviewDetailFill,
});
