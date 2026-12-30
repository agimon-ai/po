import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { ComputerActionToolCard } from './_components/ComputerActionToolCard.native';

export default defineToolRenderer({
  tools: ['computer_action'],
  message: ComputerActionToolCard,
});
