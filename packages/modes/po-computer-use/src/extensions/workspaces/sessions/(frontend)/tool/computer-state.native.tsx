import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { ComputerStateToolCard } from './_components/ComputerStateToolCard.native';

export default defineToolRenderer({
  tools: ['computer_state', 'computer_targets', 'computer_request'],
  message: ComputerStateToolCard,
});
