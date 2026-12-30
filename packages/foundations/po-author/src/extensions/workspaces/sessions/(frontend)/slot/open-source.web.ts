import { defineSlotFile } from '@agimon-ai/po-core/web';

import { parseAuthorOpenSourceAction } from '../../../../../types/authorPreview';

export default defineSlotFile({
  slot: 'author.open-source',
  description: 'Offer an action that opens a source file in an Author canvas or transient tab.',
  parse: parseAuthorOpenSourceAction,
});
