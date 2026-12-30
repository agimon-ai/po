import { defineSlotFile } from '@agimon-ai/po-core/native';

import { parseAuthorPreviewAction } from '../../../../../types/authorPreview';

export default defineSlotFile({
  slot: 'author.preview-action',
  parse: parseAuthorPreviewAction,
});
