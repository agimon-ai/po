import { defineFill } from '@agimon-ai/po-core/native';

import { exactRunControl } from '../_lib/subagentsStore.native';

export default defineFill({
  slot: 'subagents.run-control',
  id: 'exact-run',
  data: exactRunControl,
});
