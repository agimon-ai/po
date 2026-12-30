import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { ComputerExecToolCard } from './_components/ComputerExecToolCard.native';

export default defineToolRenderer({
  tools: ['computer_exec'],
  message: ComputerExecToolCard,
});
