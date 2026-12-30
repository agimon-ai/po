import { defineSlotFile } from '@agimon-ai/po-core/native';

import { parseV2, parseSubagentRunControlAction } from '../../../../../types/webSubagents';

export default defineSlotFile({
  slot: 'subagents.run-control',
  parse: (input: unknown) => parseV2(input) ?? parseSubagentRunControlAction(input),
});
