import type { PoHeadlessToolRestriction } from '@agimon-ai/po-core/headless';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';

import { ASK_USER_QUESTION_TOOL_NAME } from '../../../../../constants/tool';

export default {
  when: { state: { mode: PO_VOICE_AUTO_MODE_ID } },
  excludedTools: [ASK_USER_QUESTION_TOOL_NAME],
} satisfies PoHeadlessToolRestriction;
