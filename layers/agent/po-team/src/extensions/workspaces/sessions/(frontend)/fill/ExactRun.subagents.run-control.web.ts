import { defineFill } from '@agimon-ai/po-core/web';

import { exactRunControl } from '../_lib/subagentsStore';

export default defineFill({
  slot: 'subagents.run-control',
  id: 'exact-run',
  data: exactRunControl,
});
