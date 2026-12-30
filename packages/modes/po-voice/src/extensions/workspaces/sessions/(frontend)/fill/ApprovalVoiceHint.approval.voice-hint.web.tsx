import { defineFill } from '@agimon-ai/po-core/web';

import { voiceArmedApproval } from '../_lib/voiceMediaWakeStore';

export default defineFill({ data: { scope: 'card', ...voiceArmedApproval.source } });
