import { defineSlotFile } from '@agimon-ai/po-core/native';

import { parseSubagentOpenRunAction } from '../../../../../types/webSubagents';

export default defineSlotFile({
  slot: 'subagents.open-run',
  parse: parseSubagentOpenRunAction,
});
