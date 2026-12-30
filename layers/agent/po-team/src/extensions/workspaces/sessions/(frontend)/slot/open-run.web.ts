import { defineSlotFile } from '@agimon-ai/po-core/web';

import { parseSubagentOpenRunAction } from '../../../../../types/webSubagents';

export default defineSlotFile({
  slot: 'subagents.open-run',
  description: "Offer an action that opens a subagent run's conversation tab by the run's identity.",
  parse: parseSubagentOpenRunAction,
});
