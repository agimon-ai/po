import { defineFill } from '@agimon-ai/po-core/native';

import { subagentOpenRunAction } from '../_components/SubagentsPanel.native';

export default defineFill({
  slot: 'subagents.open-run',
  id: 'subagents',
  data: subagentOpenRunAction,
});
