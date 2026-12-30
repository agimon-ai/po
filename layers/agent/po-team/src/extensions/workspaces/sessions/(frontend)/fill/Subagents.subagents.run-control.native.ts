import { defineFill } from '@agimon-ai/po-core/native';

import { subagentRunControlAction } from '../_lib/subagentsStore.native';

export default defineFill({
  slot: 'subagents.run-control',
  id: 'subagents',
  data: subagentRunControlAction,
});
