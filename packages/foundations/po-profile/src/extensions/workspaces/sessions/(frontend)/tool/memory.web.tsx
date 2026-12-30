import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { MemoryToolMessage } from './_components/MemoryToolMessage';
import { memoryActivity } from './_lib/memoryActivity';

/** The memory namespace's recorded calls. Named by hand: the dotted tool names are not a filename. */
export default defineToolRenderer({
  tools: ['memory.write', 'memory.forget'],
  message: MemoryToolMessage,
  activity: (props) => memoryActivity(props, t),
});
