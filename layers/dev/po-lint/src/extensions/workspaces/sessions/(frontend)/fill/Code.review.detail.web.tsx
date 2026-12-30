import { defineFill } from '@agimon-ai/po-core/web';

import type { ReviewDetailFill } from '../../../../../types/reviewDetail';
import { CodeReviewDetail } from './_components/CodeReviewSheet';

const detail: ReviewDetailFill = {
  version: 1,
  reviewerId: 'code',
  component: CodeReviewDetail,
};

export default defineFill({ data: detail });
