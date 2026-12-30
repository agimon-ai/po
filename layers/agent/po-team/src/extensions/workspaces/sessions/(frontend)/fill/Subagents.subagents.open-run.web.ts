import { defineFill } from '@agimon-ai/po-core/web';

import { subagentOpenRunAction } from '../_components/AgentThreadPanel';

export default defineFill({
  slot: 'subagents.open-run',
  id: 'subagents',
  data: subagentOpenRunAction,
});
