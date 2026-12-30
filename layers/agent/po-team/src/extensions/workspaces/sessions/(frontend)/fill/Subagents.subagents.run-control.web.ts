import { defineFill } from '@agimon-ai/po-core/web';

import { subagentRunControlAction } from '../_lib/subagentsStore';

export default defineFill({
  slot: 'subagents.run-control',
  id: 'subagents',
  data: subagentRunControlAction,
});
