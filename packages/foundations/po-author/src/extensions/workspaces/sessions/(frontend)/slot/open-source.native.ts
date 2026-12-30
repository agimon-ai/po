import { defineSlotFile } from '@agimon-ai/po-core/native';

import { parseAuthorOpenSourceAction } from '../../../../../types/authorPreview';

export default defineSlotFile({
  slot: 'author.open-source',
  parse: parseAuthorOpenSourceAction,
});
