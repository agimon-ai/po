import { defineSlotFile, parseHomeGridContribution } from '@agimon-ai/po-core/native';

export default defineSlotFile({
  description: 'Add a tile to the grid of one Home tab, or to Today when it names no tab.',
  parse: parseHomeGridContribution,
});
