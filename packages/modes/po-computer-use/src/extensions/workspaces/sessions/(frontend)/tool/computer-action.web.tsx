import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { ComputerActionToolCard } from './_components/ComputerActionToolCard';
import { computerActionToolName } from './_lib/computerActionToolRender';

export default defineToolRenderer({
  tools: [computerActionToolName],
  message: ComputerActionToolCard,
});
