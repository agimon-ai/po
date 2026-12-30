import { defineFill } from '@agimon-ai/po-core/native';

import type { ReviewDetailFill } from '../../../../../types/reviewDetail';
import { CodeReviewDetail } from './_components/CodeReviewSheet.native';

const detail: ReviewDetailFill = {
  version: 1,
  reviewerId: 'code',
  component: CodeReviewDetail,
};

export default defineFill({ data: detail });
