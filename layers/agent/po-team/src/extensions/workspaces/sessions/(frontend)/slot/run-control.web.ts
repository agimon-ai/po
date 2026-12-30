import { defineSlotFile } from '@agimon-ai/po-core/web';

import { parseV2, parseSubagentRunControlAction } from '../../../../../types/webSubagents';

export default defineSlotFile({
  slot: 'subagents.run-control',
  description: 'Offer actions that steer or stop a subagent run by the run identity, with the host delivery state.',
  parse: (input: unknown) => parseV2(input) ?? parseSubagentRunControlAction(input),
});
