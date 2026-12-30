import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { ComputerStateToolCard } from './_components/ComputerStateToolCard';

export default defineToolRenderer({
  tools: ['computer_state', 'computer_targets', 'computer_request'],
  message: ComputerStateToolCard,
});
