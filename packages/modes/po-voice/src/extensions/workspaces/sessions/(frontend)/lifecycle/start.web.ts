import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startVoiceMediaRuntime } from './_components/VoiceMediaRuntime';

export default defineWebLifecycle(startVoiceMediaRuntime);
