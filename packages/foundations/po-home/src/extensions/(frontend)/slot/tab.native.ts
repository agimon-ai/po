import { defineSlotFile, parseHomeTabContribution } from '@agimon-ai/po-core/native';

export default defineSlotFile({
  description: 'Add a tab to Home. Data only: version 1 and a title. The tab shows once a po-home.grid fill names it.',
  parse: parseHomeTabContribution,
});
