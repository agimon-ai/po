import { defineSlotFile } from '@agimon-ai/po-core/web';

import { parseAuthorImageFeedbackContribution } from '../../../../../types/imageFeedback';

export default defineSlotFile({
  slot: 'author.image-feedback',
  description: 'Provide an annotation and feedback panel for an image artifact admitted by Author.',
  parse: parseAuthorImageFeedbackContribution,
});
