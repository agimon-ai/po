import { defineFill } from '@agimon-ai/po-core/native';

import { nativeArmedApproval } from '../_lib/nativeVoiceWakeStore.native';

export default defineFill({ data: { scope: 'card', ...nativeArmedApproval.source } });
