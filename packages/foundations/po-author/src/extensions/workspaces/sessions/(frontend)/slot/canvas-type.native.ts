import { defineSlotFile } from '@agimon-ai/po-core/native';

import { parseAuthorCanvasTypeContribution } from '../../../../../types/authorCanvasType';

export default defineSlotFile({
  slot: 'author.canvas-type',
  parse: parseAuthorCanvasTypeContribution,
});
