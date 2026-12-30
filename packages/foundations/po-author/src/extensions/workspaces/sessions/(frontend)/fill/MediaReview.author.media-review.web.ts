import { defineFill } from '@agimon-ai/po-core/web';
import type { MarkdownMediaReviewContribution } from '@agimon-ai/po-web-components';

import { AuthorMediaReviewPanel } from '../_components/AuthorMediaReviewPanel';

export default defineFill({
  slot: 'author.media-review',
  id: 'media-review',
  data: { version: 1, panel: AuthorMediaReviewPanel } satisfies MarkdownMediaReviewContribution,
});
