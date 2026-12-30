import { defineFill } from '@agimon-ai/po-core/web';

import type { AuthorImageFeedbackContribution } from '../../../../../types/imageFeedback';
import { AuthorImageFeedbackPanel } from '../_components/AuthorImageFeedbackPanel';

export default defineFill({
  slot: 'author.image-feedback',
  id: 'image-feedback',
  data: { version: 1, panel: AuthorImageFeedbackPanel } satisfies AuthorImageFeedbackContribution,
});
