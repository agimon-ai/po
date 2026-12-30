import { defineFill } from '@agimon-ai/po-core/web';

import type { ReviewDetailFill } from '../../../../../types/reviewDetail';
import { GoalReviewDetail } from './_components/GoalReviewDetail';

const detail: ReviewDetailFill = {
  version: 1,
  reviewerId: 'goal',
  component: GoalReviewDetail,
};

export default defineFill({
  slot: 'review.detail',
  id: 'goal',
  data: detail,
});
