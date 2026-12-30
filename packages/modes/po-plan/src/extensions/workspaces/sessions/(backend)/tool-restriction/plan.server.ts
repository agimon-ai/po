import type { PoHeadlessToolRestriction } from '@agimon-ai/po-core/headless';
import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';

export default defineContribution({
  when: { state: { mode: PO_VOICE_AUTO_MODE_ID } },
  excludedTools: ['complete_plan'],
} satisfies PoHeadlessToolRestriction);
