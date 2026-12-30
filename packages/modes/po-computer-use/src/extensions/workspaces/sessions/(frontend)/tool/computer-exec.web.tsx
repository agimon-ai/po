import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { ComputerExecToolCard } from './_components/ComputerExecToolCard';
import { computerExecToolName } from './_lib/computerExecToolRender';

export default defineToolRenderer({
  tools: [computerExecToolName],
  message: ComputerExecToolCard,
});
